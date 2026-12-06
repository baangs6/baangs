from collections import defaultdict
from datetime import date, datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError

from ..auth.utils import require_admin, require_any
from ..config import settings
from ..database import get_db
from ..utils.job_access import is_assigned_to_job
from ..utils.job_routes import compute_route, gps_point, inbound_legs
from ..utils.rate_limit import enforce_rate_limit
from ..utils.timezone import IST
from .billing import reconcile_materials

router = APIRouter(prefix="/jobs", tags=["Job Costs"])


def money(value):
    return float(Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def labour_cost(staff, hours):
    if hours == 0:
        return 0.0
    daily = staff.get("salary_type") == "daily"
    pay = staff.get("daily_wage" if daily else "monthly_salary")
    if not pay or pay < 0:
        return None
    return money(Decimal(str(pay)) * Decimal(str(hours)) / (8 if daily else 192))


def work_events(updates):
    events = []
    for row in updates:
        if row.get("work_event") not in ("start_work", "end_work") or not row.get("assigned_staff_id"):
            continue
        try:
            at = datetime.fromisoformat(row.get("update_time") or "")
        except (ValueError, TypeError):
            continue
        at = at.astimezone(IST) if at.tzinfo else IST.localize(at)
        events.append((at, row))
    return sorted(events, key=lambda event: event[0])


def visit_details(events):
    starts, visits = {}, defaultdict(list)
    for at, row in events:
        sid = row["assigned_staff_id"]
        start = starts.pop(sid, None)
        if row["work_event"] == "start_work":
            if start is not None:
                visits[sid].append({"start": start.isoformat(), "end": None, "minutes": None})
            starts[sid] = at
        else:
            visits[sid].append({"start": start.isoformat() if start else None, "end": at.isoformat(),
                                "minutes": round((at - start).total_seconds() / 60) if start else None})
    for sid, start in starts.items():
        visits[sid].append({"start": start.isoformat(), "end": None, "minutes": None})
    return visits


def allocated_paise(amount, jobs, job_id):
    if job_id not in jobs:
        return 0
    cents = int(Decimal(str(amount)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP) * 100)
    share, remainder = divmod(cents, len(jobs))
    return share + int(jobs.index(job_id) < remainder)


async def food_shares(db, events, job_id):
    staff_days = {(row["assigned_staff_id"], at.date().isoformat()) for at, row in events}
    if not staff_days:
        return {}
    day_list = sorted(staff_days)
    updates = await db.daily_updates.find({"work_event": {"$in": ["start_work", "end_work"]}, "$or": [
        {"assigned_staff_id": sid, "update_time": {"$gte": day, "$lt": (date.fromisoformat(day) + timedelta(days=1)).isoformat()}}
        for sid, day in day_list
    ]}).to_list(None)
    jobs_by_day = defaultdict(set)
    for at, row in work_events(updates):
        if row.get("job_id"):
            jobs_by_day[(row["assigned_staff_id"], at.date().isoformat())].add(row["job_id"])
    claims = await db.attendance_allowances.find({"expense_type": "food", "$or": [
        {"staff_id": sid, "date": day} for sid, day in day_list
    ]}).to_list(None)
    totals = defaultdict(lambda: [0, 0])
    for claim in claims:
        sid, day = claim["staff_id"], claim["date"]
        jobs = sorted(jobs_by_day[(sid, day)])
        amount = max(0, claim.get("amount") or 0)
        paid = min(amount, max(0, claim.get("paid_amount") or 0))
        paid_share = allocated_paise(paid, jobs, job_id)
        totals[sid][0] += paid_share
        totals[sid][1] += allocated_paise(amount, jobs, job_id) - paid_share
    return totals


async def get_job(db, job_id):
    job = await db.jobs.find_one({"job_id": job_id})
    if not job:
        raise HTTPException(404, "Job not found")
    return job


class LabourEntry(BaseModel):
    hours: float = Field(ge=0, le=1000, allow_inf_nan=False)
    fixed_cost: float | None = Field(default=None, ge=0, le=10000000, allow_inf_nan=False)
    travel_km: float | None = Field(default=None, ge=0, le=10000, allow_inf_nan=False)
    mileage_rate: float | None = Field(default=None, ge=0, le=10000, allow_inf_nan=False)


@router.put("/{job_id}/labour/{staff_id}")
async def save_labour(job_id: str, staff_id: str, data: LabourEntry, user=Depends(require_any)):
    admin = user["role"] == "admin"
    if not admin and (user["role"] != "technician" or user.get("staff_id") != staff_id or data.fixed_cost is not None or data.mileage_rate is not None):
        raise HTTPException(403, "You can only record your own hours")
    db = get_db()
    job = await get_job(db, job_id)
    key = {"_id": {"job_id": job_id, "staff_id": staff_id}}
    if not admin and not is_assigned_to_job(job, staff_id):
        raise HTTPException(403, "Not assigned to this job")
    if admin and not is_assigned_to_job(job, staff_id) and not await db.job_labour.find_one(key):
        raise HTTPException(400, "Staff member is not assigned to this job")
    staff = await db.staff.find_one({"staff_id": staff_id}) or {}
    cost = data.fixed_cost if data.fixed_cost is not None else labour_cost(staff, data.hours)
    fields = data.model_dump(include={"travel_km", "mileage_rate"} if admin else {"travel_km"}, exclude_unset=True)
    try:
        await db.job_labour.update_one(
            key if admin else {**key, "admin_confirmed": {"$ne": True}},
            {"$set": {"job_id": job_id, "staff_id": staff_id, "hours": data.hours,
                      "cost": cost, "fixed_cost": data.fixed_cost, "admin_confirmed": admin, **fields}}, upsert=True,
        )
    except DuplicateKeyError:
        raise HTTPException(409, "Hours are already recorded or locked. Ask an admin to correct them.")
    return {"hours": data.hours}


@router.get("/{job_id}/labour/me")
async def my_labour(job_id: str, user=Depends(require_any)):
    db = get_db()
    job = await get_job(db, job_id)
    if user["role"] != "technician" or not is_assigned_to_job(job, user.get("staff_id")):
        raise HTTPException(403, "Not assigned to this job")
    row = await db.job_labour.find_one({"_id": {"job_id": job_id, "staff_id": user["staff_id"]}})
    return {"hours": row["hours"] if row else None, "travel_km": row.get("travel_km") if row else None,
            "locked": bool(row and row.get("admin_confirmed"))}


@router.post("/{job_id}/routed-travel")
async def routed_travel(job_id: str, request: Request, response: Response, user=Depends(require_admin)):
    key = settings.GOOGLE_MAPS_ROUTES_API_KEY
    if not key or not key.get_secret_value().strip():
        raise HTTPException(503, "Google Routes is not configured on the backend.")
    db = get_db()
    await get_job(db, job_id)
    await enforce_rate_limit(db, request, "job-routed-travel", 4, 60, user["user_id"], per_ip=False)
    starts = work_events(await db.daily_updates.find({"job_id": job_id, "work_event": "start_work"}).to_list(None))
    if len(starts) > 12:
        raise HTTPException(400, "This job has more than 12 recorded starts. Use confirmed mileage for this job.")
    groups = sorted({(row["assigned_staff_id"], at.date().isoformat()) for at, row in starts})
    response.headers["Cache-Control"] = "no-store"
    if not groups:
        return {"legs": []}
    events = work_events(await db.daily_updates.find({"work_event": {"$in": ["start_work", "end_work"]}, "$or": [
        {"assigned_staff_id": sid, "update_time": {"$gte": day, "$lt": (date.fromisoformat(day) + timedelta(days=1)).isoformat()}}
        for sid, day in groups
    ]}).to_list(None))
    attendance = await db.attendance.find({"$or": [{"staff_id": sid, "date": day} for sid, day in groups]}).to_list(None)
    checkins = {}
    for row in attendance:
        point = gps_point(row.get("checkin_latitude"), row.get("checkin_longitude"))
        if not point:
            continue
        try:
            at = datetime.fromisoformat(row.get("checkin_time") or "")
        except (ValueError, TypeError):
            continue
        checkins[(row["staff_id"], row["date"])] = (at.astimezone(IST) if at.tzinfo else IST.localize(at), point)
    results = []
    async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
        for leg, origin, destination in inbound_legs(events, checkins, job_id):
            if not origin or not destination:
                results.append({**leg, "status": "missing_gps"})
                continue
            try:
                route = await compute_route(client, key.get_secret_value(), origin, destination)
            except (httpx.HTTPError, ValueError, TypeError):
                route = None
            results.append({**leg, **route, "status": "routed"} if route else {**leg, "status": "unavailable"})
    return {"legs": results}


@router.get("/{job_id}/profitability")
async def profitability(job_id: str, _=Depends(require_admin)):
    db = get_db()
    job = await get_job(db, job_id)
    entries = {row["staff_id"]: row for row in await db.job_labour.find({"job_id": job_id}).to_list(None)}
    updates = await db.daily_updates.find({"job_id": job_id}).to_list(None)
    events = work_events(updates)
    visits = visit_details(events)
    food = await food_shares(db, events, job_id)
    staff_ids = [sid for sid in dict.fromkeys([job.get("assigned_staff_id"), *(job.get("additional_staff_ids") or []), *entries, *visits]) if sid]
    staff = {row["staff_id"]: row.get("name") or row.get("full_name") for row in await db.staff.find({"staff_id": {"$in": staff_ids}}).to_list(None)}
    labour = []
    for sid in staff_ids:
        entry = entries.get(sid, {})
        km, rate = entry.get("travel_km"), entry.get("mileage_rate")
        travel = 0 if km == 0 else money(Decimal(str(km)) * Decimal(str(rate))) if km is not None and rate is not None else None
        paid_food, pending_food = food.get(sid, (0, 0))
        labour.append({"staff_id": sid, "name": staff.get(sid) or sid, "hours": entry.get("hours"),
                       "cost": entry.get("cost"), "fixed_cost": entry.get("fixed_cost"), "visits": visits[sid],
                       "travel_km": km, "mileage_rate": rate, "travel_cost": travel,
                       "food_cost": paid_food / 100, "food_pending": pending_food / 100})
    usage = await db.job_inventory_usage.find({"job_id": job_id}).to_list(None)
    missing = [row.get("item_name") or row.get("barcode") for row in usage if row.get("unit_purchase_cost") is None]
    for update in updates:
        for item in update.get("manual_inventory_items") or []:
            if isinstance(item, dict) and item.get("verification_status") != "verified":
                missing.append(item.get("item_name") or "Unverified product")
    materials = money(sum(row["quantity_used"] * (row.get("unit_purchase_cost") or 0) for row in usage))
    labour_total = money(sum(row["cost"] or 0 for row in labour))
    bill = await db.billing.find_one({"job_id": job_id})
    if bill:
        bill = await reconcile_materials(db, bill, usage)
    revenue = bill["invoice_amount"] if bill else None
    expenses = money(bill.get("expense") or 0) if bill else money(sum(row.get("expense") or 0 for row in updates))
    travel_total = money(sum(row["travel_cost"] or 0 for row in labour))
    food_total = money(sum(row["food_cost"] for row in labour))
    incomplete = bool(missing or not labour or any(row["cost"] is None or row["travel_cost"] is None for row in labour))
    profit = money(revenue - materials - labour_total - travel_total - food_total - expenses) if revenue is not None and not incomplete else None
    return {"revenue": revenue, "materials": materials, "labour": labour, "labour_total": labour_total,
            "expenses": expenses, "travel_total": travel_total, "food_total": food_total,
            "food_pending": money(sum(row["food_pending"] for row in labour)), "missing_materials": list(dict.fromkeys(missing)),
            "incomplete": incomplete, "profit": profit,
            "margin": money(profit / revenue * 100) if revenue and profit is not None else None}
