from datetime import datetime, timedelta
from fastapi import APIRouter, HTTPException, Depends, Query
from typing import List, Optional
import pytz
from pymongo.errors import OperationFailure
from ..utils.inventory_serials import ensure_serial_unissued, validate_serial
from ..utils.inventory_costs import unit_stock_cost
from ..utils.inventory_writes import next_inventory_barcode
from ..utils.invoice_lock import require_editable_invoice
from pydantic import BaseModel, Field
from ..models.daily_update import DailyUpdateCreate, DailyUpdateResponse, DoubtReview, ManualInventoryVerify, LearningEntry
from ..auth.utils import require_admin, require_admin_or_manager, get_current_user
from ..database import get_db, get_db_mode
from ..utils.id_generator import generate_update_id, generate_usage_id, generate_transaction_id, generate_inventory_item_id
from ..utils.timezone import now_ist_str
from ..models.inventory import TransactionType
from ..utils.notifications import notify_roles
from ..utils.job_access import is_assigned_to_job
from ..utils.amc import complete_visit, sync_bill
from ..utils.billing_history import billing_history
import uuid

router = APIRouter(prefix="/updates", tags=["Daily Updates"])
IST = pytz.timezone("Asia/Kolkata")


def _location_dict(location):
    return location.model_dump() if location else None


def _map_location_from_geo(location: dict | None) -> str | None:
    if not location:
        return None
    latitude = location.get("latitude")
    longitude = location.get("longitude")
    if not isinstance(latitude, (int, float)) or not isinstance(longitude, (int, float)):
        return None
    return f"{latitude:.6f},{longitude:.6f}"


def _normalize_manual_items(value):
    if isinstance(value, list):
        return [item for item in value if isinstance(item, dict)]
    if isinstance(value, dict):
        if "$" in value and isinstance(value["$"], dict):
            return [value["$"]]
        return []
    return []


def _ms_key(model_number: str, serial_number: str) -> str:
    return f"{(model_number or '').strip().lower()}|{(serial_number or '').strip().lower()}"


async def _persist_job_update(db, session, data, job, staff_id, staff_name, update_doc,
                              reserved_quantities, transaction_records, inventory_records):
    if inventory_records or data.service_charge or data.service_bill or data.invoice_amount or data.collected_amount or data.expense:
        require_editable_invoice(await db.billing.find_one({"job_id": data.job_id}, session=session))
    stocks = {}
    for record in inventory_records:
        barcode = record["barcode"]
        if barcode not in stocks:
            stocks[barcode] = await db.inventory.find_one({"barcode": barcode, "status": "active"}, session=session)
        stock = stocks[barcode]
        if not stock:
            raise HTTPException(409, "Inventory changed; please retry the update")
        validate_serial(stock, record.get("serial_number"), record["quantity_used"])
        record["unit_purchase_cost"] = unit_stock_cost(stock, record.get("serial_number"))
        if record.get("serial_number"):
            await ensure_serial_unissued(db, session, record.get("model_number"), record["barcode"], record["serial_number"], check_quarantine=True)
    for barcode, quantity in reserved_quantities.items():
        updated_item = await db.inventory.find_one_and_update(
            {"barcode": barcode, "status": "active", "current_quantity": {"$gte": quantity}},
            {"$inc": {"current_quantity": -quantity}, "$set": {"updated_at": now_ist_str()}},
            session=session,
            return_document=True,
        )
        if updated_item is None:
            raise HTTPException(status_code=409, detail="Inventory changed; please retry the update")
        balance = updated_item["current_quantity"] + quantity
        for record in transaction_records:
            if record["barcode"] == barcode:
                balance += record["quantity_changed"]
                record["balance_after_transaction"] = balance

    for movement, usage in zip(transaction_records, inventory_records):
        movement.update(purchase_price=usage.get("unit_purchase_cost"), selling_price=usage["unit_selling_price"])
    await db.daily_updates.insert_one(update_doc, session=session)
    if transaction_records:
        await db.inventory_transactions.insert_many(transaction_records, session=session)
        await db.job_inventory_usage.insert_many(inventory_records, session=session)

    if data.status == "complete":
        job = await complete_visit(db, job, session=session)
    job_update = {"status": data.status}
    if data.status == 'complete' and job.get('status') != 'complete':
        job_update['report_completed_at'] = now_ist_str()
    if data.work_event == "start_work":
        map_location = _map_location_from_geo(update_doc["location"])
        job_update.update({
            "work_started_at": update_doc["update_time"],
            "work_started_by": staff_name or staff_id,
            "work_start_location": update_doc["location"],
        })
        if map_location and not job.get("branch_id"):
            job_update["map_location"] = map_location
    elif data.work_event == "end_work":
        job_update.update({
            "work_ended_at": update_doc["update_time"],
            "work_ended_by": staff_name or staff_id,
            "work_end_location": update_doc["location"],
        })

    result = await db.jobs.update_one({"job_id": data.job_id}, {"$set": job_update}, session=session)
    if result is not None and not result.matched_count:
        raise HTTPException(409, "Job no longer exists")
    if data.work_event == "start_work" and job_update.get("map_location") and job.get("customer_id") and not job.get("branch_id"):
        await db.customers.update_one(
            {"customer_id": job["customer_id"]},
            {"$set": {"map_location": job_update["map_location"]}},
            session=session,
        )

    service_charge = float(data.service_charge or data.service_bill or data.invoice_amount or 0)
    should_update_billing = (
        (bool(inventory_records) and bool(await db.billing.find_one({"job_id": data.job_id}, session=session)))
        or bool(data.expense and data.expense > 0)
        or bool(data.collected_amount and data.collected_amount > 0)
        or service_charge > 0
    )
    if should_update_billing:
        from .billing import calc_profit
        from ..utils.id_generator import generate_billing_id
        from ..utils.timezone import today_ist_str

        material_amount = await _compute_material_amount(db, data.job_id, session=session)
        billing = await db.billing.find_one({"job_id": data.job_id}, session=session)
        if not billing:
            service_amount = service_charge
            invoice_amount = material_amount + service_amount
            collected = float(data.collected_amount or 0)
            expense = float(data.expense or 0)
            profit, profit_pct = calc_profit(invoice_amount, collected, expense, material_amount)
            billing_doc = {
                "billing_id": generate_billing_id(),
                "job_id": data.job_id,
                "customer_name": job.get("customer_name"),
                "complete_date": today_ist_str(),
                "work_type": job.get("work_type"),
                "invoice_amount": invoice_amount,
                "service_amount": service_amount,
                "expense": expense,
                "material_amount": material_amount,
                "profit": profit,
                "profit_percentage": profit_pct,
                "collected_amount": collected,
                "payment_mode": "cash",
                "payment_id": "",
            }
            billing_doc.update(billing_history(None, billing_doc))
            await db.billing.insert_one(billing_doc, session=session)
        else:
            existing_service = billing.get("service_gross_amount", billing.get("service_amount"))
            if existing_service is None:
                existing_service = max(
                    0.0,
                    float(billing.get("invoice_amount") or 0.0)
                    - float(billing.get("material_amount") or 0.0),
                )
            new_service = float(existing_service) + service_charge
            new_invoice = material_amount + new_service
            new_expense = (billing.get("expense") or 0.0) + float(data.expense or 0)
            new_collected = (billing.get("collected_amount") or 0.0) + float(data.collected_amount or 0)
            profit, profit_pct = calc_profit(new_invoice, new_collected, new_expense, material_amount)
            await db.billing.update_one(
                {"billing_id": billing["billing_id"]},
                {"$set": {
                    "invoice_amount": new_invoice,
                    "service_amount": new_service,
                    **({"service_gross_amount": new_service, "material_gross_amount": material_amount} if job.get("amc_benefits") else {}),
                    "expense": new_expense,
                    "collected_amount": new_collected,
                    "material_amount": material_amount,
                    "profit": profit,
                    "profit_percentage": profit_pct,
                    **billing_history(billing, {**billing, "invoice_amount": new_invoice, "collected_amount": new_collected}),
                }},
                session=session,
            )

    await sync_bill(db, job, session=session)


async def _compute_material_amount(db, job_id: str, session=None) -> float:
    usage_docs = await db.job_inventory_usage.find({"job_id": job_id}, session=session).to_list(2000)
    if not usage_docs:
        return 0.0

    total = 0.0
    for usage in usage_docs:
        qty = float(usage.get("quantity_used", 0) or 0)
        if qty <= 0:
            continue

        unit_amount = usage.get("unit_selling_price")
        if unit_amount is None:
            inv_item = None
            inv_id = usage.get("inventory_item_id")
            if inv_id:
                inv_item = await db.inventory.find_one({"_id": inv_id}, session=session)
            if not inv_item:
                inv_item = await db.inventory.find_one({"barcode": usage.get("barcode")}, session=session)
            unit_amount = float((inv_item or {}).get("selling_price", 0) or 0)
        else:
            unit_amount = float(unit_amount or 0)

        total += qty * unit_amount

    return round(total, 2)


@router.get("/job/{job_id}", response_model=List[DailyUpdateResponse])
async def get_job_updates(job_id: str, current_user: dict = Depends(get_current_user)):
    db = get_db()
    job = await db.jobs.find_one({"job_id": job_id})
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    if current_user.get("role") == "sales" or (current_user.get("role") == "technician" and not is_assigned_to_job(job, current_user.get("staff_id"))):
        raise HTTPException(status_code=403, detail="Access denied")
    updates = await db.daily_updates.find({"job_id": job_id}).sort("update_time", -1).to_list(None)
    return [_fmt(u) for u in updates]


@router.get("/learning-log")
async def learning_log(
    period: str = Query("day", pattern="^(day|week|month|year|custom)$"),
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    staff_id: Optional[str] = None,
    doubt_status: Optional[str] = None,
    _=Depends(require_admin_or_manager),
):
    db = get_db()
    today = datetime.now(IST).date()
    if period == "day":
        start = end = today
    elif period == "week":
        start = today - timedelta(days=today.weekday())
        end = start + timedelta(days=6)
    elif period == "month":
        start = today.replace(day=1)
        next_month = (start.replace(day=28) + timedelta(days=4)).replace(day=1)
        end = next_month - timedelta(days=1)
    elif period == "year":
        start = today.replace(month=1, day=1)
        end = today.replace(month=12, day=31)
    else:
        try:
            start = datetime.strptime(date_from or "", "%Y-%m-%d").date()
            end = datetime.strptime(date_to or date_from or "", "%Y-%m-%d").date()
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Custom date range is required") from exc

    query = {
        "update_time": {"$gte": f"{start.isoformat()}T00:00:00", "$lte": f"{end.isoformat()}T23:59:59.999999"},
        "$or": [
            {"issues_faced": {"$exists": True, "$nin": [None, ""]}},
            {"learning_notes": {"$exists": True, "$nin": [None, ""]}},
        ],
    }
    if staff_id:
        query["assigned_staff_id"] = staff_id
    records = await db.daily_updates.find(query).sort("update_time", -1).to_list(1000)
    if doubt_status:
        records = [
            record for record in records
            if (record.get("doubt_status") or ("open" if record.get("issues_faced") else "resolved")) == doubt_status
        ]
    job_ids = list({record.get("job_id") for record in records if record.get("job_id")})
    jobs = await db.jobs.find({"job_id": {"$in": job_ids}}).to_list(len(job_ids) or 1)
    jobs_by_id = {job.get("job_id"): job for job in jobs}
    items = []
    for record in records:
        job = jobs_by_id.get(record.get("job_id"), {})
        items.append({
            **_fmt(record),
            "customer_name": job.get("customer_name"),
            "phone_number": job.get("phone_number"),
        })
    return {
        "period": period,
        "date_from": start.isoformat(),
        "date_to": end.isoformat(),
        "summary": {
            "total": len(items),
            "doubts": sum(1 for item in items if item.get("issues_faced")),
            "open_doubts": sum(1 for item in items if item.get("issues_faced") and item.get("doubt_status", "open") == "open"),
            "learnings": sum(1 for item in items if item.get("learning_notes")),
        },
        "items": items,
    }


@router.post("/learning-log")
async def create_learning_entry(data: LearningEntry, current_user: dict = Depends(require_admin_or_manager)):
    db = get_db()
    if not data.note.strip():
        raise HTTPException(status_code=400, detail="A note is required")
    job = await db.jobs.find_one({"job_id": data.job_id})
    person = await db.staff.find_one({"staff_id": data.staff_id})
    if not job or not person:
        raise HTTPException(status_code=404, detail="Job or technician not found")
    if not is_assigned_to_job(job, data.staff_id):
        raise HTTPException(status_code=400, detail="Select a technician assigned to this job")
    entry = {
        "update_id": generate_update_id(), "job_id": data.job_id,
        "assigned_staff_id": data.staff_id, "staff_name": person.get("name") or person.get("full_name") or data.staff_id,
        "update_time": now_ist_str(), "status": job.get("status", "in_progress"),
        "learning_category": data.category.strip() or "General",
        "issues_faced": data.note.strip() if data.kind == "doubt" else None,
        "learning_notes": data.note.strip() if data.kind == "learning" else None,
        "doubt_status": "open" if data.kind == "doubt" else "resolved",
        "created_by": current_user.get("username"),
    }
    await db.daily_updates.insert_one(entry)
    return {**_fmt(entry), "customer_name": job.get("customer_name")}


@router.patch("/{update_id}/doubt-review")
async def review_doubt(update_id: str, data: DoubtReview, current_user: dict = Depends(require_admin_or_manager)):
    if data.doubt_status not in {"open", "answered", "resolved"}:
        raise HTTPException(status_code=400, detail="Invalid doubt status")
    db = get_db()
    values = {
        "doubt_status": data.doubt_status,
        "admin_reply": (data.admin_reply or "").strip() or None,
        "replied_at": now_ist_str(),
        "replied_by": current_user.get("full_name") or current_user.get("username"),
    }
    record = await db.daily_updates.find_one({"update_id": update_id})
    if not record or not (record.get("issues_faced") or record.get("learning_notes")):
        raise HTTPException(status_code=404, detail="Learning or doubt not found")
    if (data.team_sop if data.team_sop is not None else record.get("team_sop")) and not ((data.admin_reply or "").strip() or record.get("learning_notes")):
        raise HTTPException(status_code=400, detail="Add a resolution before saving a team SOP")
    for field in ("team_sop", "site_visit_required"):
        if getattr(data, field) is not None:
            values[field] = getattr(data, field)
    result = await db.daily_updates.find_one_and_update(
        {"update_id": update_id},
        {"$set": values},
        return_document=True,
    )
    if not result:
        raise HTTPException(status_code=404, detail="Doubt not found")
    return _fmt(result)


class VisitNoteCreate(BaseModel):
    visit_notes: str = Field(min_length=1, max_length=5000)


@router.post("/job/{job_id}/visit-notes")
async def add_visit_note(job_id: str, data: VisitNoteCreate, current_user: dict = Depends(get_current_user)):
    if current_user.get("role") not in ("admin", "manager", "technician"):
        raise HTTPException(403, "Insufficient permissions")
    note = data.visit_notes.strip()
    if not note:
        raise HTTPException(400, "A visit note is required")
    db = get_db()
    job = await db.jobs.find_one({"job_id": job_id})
    if not job:
        raise HTTPException(404, "Job not found")
    staff_id = current_user.get("staff_id")
    if current_user["role"] == "technician" and not is_assigned_to_job(job, staff_id):
        raise HTTPException(403, "Not assigned to this job")
    staff = await db.staff.find_one({"staff_id": staff_id}) if staff_id else None
    record = {
        "update_id": generate_update_id(), "update_time": now_ist_str(),
        "job_id": job_id, "assigned_staff_id": staff_id or "",
        "staff_name": (staff or {}).get("name") or (staff or {}).get("full_name") or current_user.get("full_name") or current_user.get("username"),
        "created_by_user_id": current_user["user_id"],
        "status": job.get("status"), "work_type": job.get("work_type"),
        "visit_notes": note, "work_event": "visit_note",
    }
    # Notes are append-only and must not run completion, billing or stock actions.
    await db.daily_updates.insert_one(record)
    return _fmt(record)


@router.post("/", response_model=DailyUpdateResponse)
async def create_update(data: DailyUpdateCreate, current_user: dict = Depends(get_current_user)):
    if current_user.get("role") not in ("admin", "manager", "technician"):
        raise HTTPException(status_code=403, detail="Insufficient permissions")
    db = get_db()
    job = await db.jobs.find_one({"job_id": data.job_id})
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")

    if current_user["role"] == "technician":
        if not is_assigned_to_job(job, current_user.get("staff_id")):
            raise HTTPException(status_code=403, detail="Not assigned to this job")

    # Get staff info
    staff_id = current_user.get("staff_id") or job.get("assigned_staff_id", "")
    staff_name = ""
    if staff_id:
        staff = await db.staff.find_one({"staff_id": staff_id})
        if staff:
            staff_name = staff.get("name") or staff.get("full_name") or staff_id

    # Validate and process inventory usage
    inventory_records = []
    transaction_records = []
    reserved_quantities = {}
    processed_inventory = []

    update_id = generate_update_id()
    duplicate_key_set = set()

    # Existing used model+serial for this job (to prevent re-adding same hardware item)
    existing_usage = await db.job_inventory_usage.find({"job_id": data.job_id}).to_list(2000)
    for usage in existing_usage:
        model_existing = usage.get("model_number")
        serial_existing = usage.get("serial_number")
        if model_existing and serial_existing:
            duplicate_key_set.add(_ms_key(model_existing, serial_existing))

    if data.inventory_used:
        for item_usage in data.inventory_used:
            inv_item = await db.inventory.find_one({"barcode": item_usage.barcode, "status": "active"})
            if not inv_item:
                raise HTTPException(status_code=400, detail=f"Inventory item not found for barcode: {item_usage.barcode}")

            model_number = inv_item.get("model_number")
            serial_number = validate_serial(inv_item, item_usage.serial_number, item_usage.quantity_used)
            if model_number and serial_number:
                key = _ms_key(model_number, serial_number)
                if key in duplicate_key_set:
                    raise HTTPException(status_code=400, detail=f"Duplicate hardware entry: model '{model_number}' and serial '{serial_number}' already added")
                duplicate_key_set.add(key)
            
            reserved = reserved_quantities.get(item_usage.barcode, 0)
            if inv_item["current_quantity"] < reserved + item_usage.quantity_used:
                raise HTTPException(status_code=400, detail=f"Insufficient stock for {inv_item['item_name']}. Available: {inv_item['current_quantity']}")
                
            reserved_quantities[item_usage.barcode] = reserved + item_usage.quantity_used
            new_quantity = inv_item["current_quantity"] - reserved_quantities[item_usage.barcode]
            
            # Prepare db operations
            
            item_doc_id = str(inv_item["_id"])
            
            # Usage log
            usage_doc = {
                "_id": generate_usage_id(),
                "job_id": data.job_id,
                "job_update_id": update_id,
                "inventory_item_id": item_doc_id,
                "barcode": item_usage.barcode,
                "item_name": inv_item["item_name"],
                "model_number": inv_item.get("model_number"),
                "serial_number": serial_number or None,
                "quantity_used": item_usage.quantity_used,
                "unit_selling_price": float(inv_item.get("selling_price", 0) or 0),
                "warranty_years": item_usage.warranty_years if "warranty_years" in item_usage.model_fields_set else inv_item.get("warranty_years"),
                "technician_id": staff_id,
                "usage_datetime": now_ist_str()
            }
            inventory_records.append(usage_doc)
            processed_inventory.append({key: value for key, value in usage_doc.items() if key != "unit_purchase_cost"})
            
            # Transaction log
            txn_doc = {
                "_id": generate_transaction_id(),
                "inventory_item_id": item_doc_id,
                "barcode": item_usage.barcode,
                "serial_number": serial_number or None,
                "transaction_type": TransactionType.STOCK_USED,
                "quantity_changed": -item_usage.quantity_used,
                "balance_after_transaction": new_quantity,
                "linked_job_id": data.job_id,
                "customer_details": f"{job.get('customer_name', '')} | {job.get('phone_number', '')} | {job.get('location', '')}".strip(" |"),
                "linked_technician_id": staff_id,
                "done_by_user_id": current_user["user_id"],
                "transaction_datetime": now_ist_str(),
                "remarks": f"Used in job {data.job_id}"
            }
            transaction_records.append(txn_doc)

    manual_inventory_items = []
    if data.manual_inventory_items:
        for item_usage in data.manual_inventory_items:
            model_number = item_usage.model_number
            serial_number = item_usage.serial_number
            if model_number and serial_number:
                key = _ms_key(model_number, serial_number)
                if key in duplicate_key_set:
                    raise HTTPException(status_code=400, detail=f"Duplicate hardware entry: model '{model_number}' and serial '{serial_number}' already added")
                duplicate_key_set.add(key)

            manual_doc = item_usage.model_dump()
            manual_doc.update({
                "manual_item_id": generate_usage_id(),
                "verification_status": "pending",
                "technician_id": staff_id,
                "submitted_at": now_ist_str(),
            })
            manual_inventory_items.append(manual_doc)

    update_doc = {
        "update_id": update_id,
        "update_time": now_ist_str(),
        "job_id": data.job_id,
        "assigned_staff_id": staff_id,
        "staff_name": staff_name,
        "work_type": data.work_type or job.get("work_type"),
        "status": data.status,
        "work_event": data.work_event,
        "location": _location_dict(data.location),
        "visit_notes": data.visit_notes,
        "issues_faced": data.issues_faced,
        "learning_notes": data.learning_notes,
        "learning_category": data.learning_category,
        "doubt_status": "open" if data.issues_faced else "resolved",
        "expense": data.expense or 0.0,
        "service_charge": data.service_charge or data.service_bill or data.invoice_amount or 0.0,
        "service_bill": data.service_bill or 0.0,
        "collected_amount": data.collected_amount or 0.0,
        "invoice": data.invoice,
        "invoice_amount": data.invoice_amount or data.service_bill or 0.0,
        "inventory_used": processed_inventory,
        "manual_inventory_items": manual_inventory_items,
    }
    if get_db_mode() != "mongo":
        raise HTTPException(status_code=503, detail="Job updates require a transactional MongoDB deployment")
    try:
        async with await db.client.start_session() as session:
            async with session.start_transaction():
                await _persist_job_update(
                    db, session, data, job, staff_id, staff_name, update_doc,
                    reserved_quantities, transaction_records, inventory_records,
                )
    except OperationFailure as exc:
        if exc.code == 20:
            raise HTTPException(status_code=503, detail="Job updates require a MongoDB replica set or sharded cluster") from exc
        raise

    if current_user.get("role") == "technician":
        try:
            await notify_roles(
                db,
                ["admin"],
                "Technician Job Update",
                f"{data.job_id} changed to {data.status} by {staff_name or current_user.get('username')}",
                {"job_id": data.job_id, "status": data.status, "type": "technician_update"},
            )
        except Exception as exc:
            print(f"Unable to send technician update notification: {exc}")
    return _fmt(update_doc)


@router.patch("/{update_id}/manual-inventory/{manual_item_id}/verify")
async def verify_manual_inventory(
    update_id: str,
    manual_item_id: str,
    data: ManualInventoryVerify,
    current_user: dict = Depends(require_admin),
):
    if get_db_mode() != "mongo":
        raise HTTPException(503, "Manual inventory verification requires transactional MongoDB")
    db = get_db()
    try:
        async with await db.client.start_session() as session:
            return await session.with_transaction(
                lambda active: _verify_manual_inventory(db, active, update_id, manual_item_id, data, current_user)
            )
    except OperationFailure as exc:
        if exc.code == 20:
            raise HTTPException(503, "Manual inventory verification requires a MongoDB replica set or sharded cluster") from exc
        raise


async def _verify_manual_inventory(db, session, update_id, manual_item_id, data, current_user):
    update = await db.daily_updates.find_one({"update_id": update_id}, session=session)
    if not update:
        raise HTTPException(status_code=404, detail="Update not found")

    manual_items = _normalize_manual_items(update.get("manual_inventory_items", []))
    existing = next((item for item in manual_items if item.get("manual_item_id") == manual_item_id), None)
    if not existing:
        raise HTTPException(status_code=404, detail="Manual inventory item not found")
    if existing.get("verification_status") == "verified":
        raise HTTPException(status_code=409, detail="This item is already verified")

    # Combine data
    merged_data = {
        **existing,
        **{key: value for key, value in data.model_dump().items() if value is not None},
    }
    
    qty_used = float(merged_data.get("quantity_used", 0))
    barcode = merged_data.get("barcode", "").strip()
    item_name = merged_data.get("item_name", "").strip()
    purchase_price = float(merged_data.get("purchase_price") or 0.0)
    selling_price = float(merged_data.get("selling_price") or 0.0)
    opening = merged_data.get("opening_quantity")
    opening_quantity = float(opening) if opening is not None else qty_used
    if qty_used <= 0 or opening_quantity < qty_used:
        raise HTTPException(400, "Opening quantity must cover the quantity used")
    
    if not barcode and not item_name:
         raise HTTPException(status_code=400, detail="Barcode or item name must be provided")

    model_number = (merged_data.get("model_number") or "").strip()
    serial_number = (merged_data.get("serial_number") or "").strip()
    now_str = now_ist_str()
    # Always create a new inventory item from verified manual entry.
    # This prevents overwriting existing item IDs when admin verifies technician entries.
    barcode = await next_inventory_barcode(db, session)
    if serial_number:
        if qty_used != 1 or opening_quantity != 1:
            raise HTTPException(400, "A single serial number requires one unit")
        await ensure_serial_unissued(db, session, model_number or "MANUAL", barcode, serial_number, check_quarantine=True)
    job_id = update["job_id"]
    require_editable_invoice(await db.billing.find_one({"job_id": job_id}, session=session))
    result = await db.jobs.update_one({"job_id": job_id}, {"$inc": {"items_revision": 1}}, session=session)
    if not result.matched_count:
        raise HTTPException(409, "Job no longer exists")
    item_doc_id = generate_inventory_item_id()
    new_quantity = opening_quantity - qty_used
    new_item = {
        "_id": item_doc_id,
        "barcode": barcode,
        "item_name": item_name,
        "model_number": model_number or "MANUAL",
        "serial_number": serial_number or None,
        "serial_numbers": [serial_number] if serial_number else [],
        "category": merged_data.get("category") or "Miscellaneous",
        "brand": merged_data.get("brand"),
        "unit_type": merged_data.get("unit_type") or "Pcs",
        "purchase_price": purchase_price,
        "selling_price": selling_price,
        "warranty_years": merged_data.get("warranty_years"),
        "opening_quantity": opening_quantity,
        "current_quantity": new_quantity,
        "minimum_stock_level": 0.0,
        "item_photo": None,
        "remarks": merged_data.get("remarks"),
        "status": "active",
        "created_at": now_str,
        "updated_at": now_str
    }
    await db.inventory.insert_one(new_item, session=session)

    # Record Usage & Transaction
    technician_id = update.get("assigned_staff_id")
    
    usage_doc = {
        "_id": generate_usage_id(),
        "job_id": job_id,
        "job_update_id": update_id,
        "inventory_item_id": item_doc_id,
        "barcode": barcode,
        "item_name": item_name,
        "model_number": model_number or "MANUAL",
        "serial_number": serial_number or None,
        "quantity_used": qty_used,
        "unit_selling_price": selling_price,
        "unit_purchase_cost": purchase_price or None,
        "warranty_years": merged_data.get("warranty_years"),
        "technician_id": technician_id,
        "usage_datetime": now_str
    }
    
    txn_doc = {
        "_id": generate_transaction_id(),
        "inventory_item_id": item_doc_id,
        "barcode": barcode,
        "serial_number": serial_number or None,
        "transaction_type": TransactionType.STOCK_USED,
        "quantity_changed": -qty_used,
        "balance_after_transaction": new_quantity,
        "linked_job_id": job_id,
        "linked_technician_id": technician_id,
        "done_by_user_id": current_user["user_id"],
        "transaction_datetime": now_str,
        "remarks": f"Verified manual usage in job {job_id}"
    }

    await db.job_inventory_usage.insert_one(usage_doc, session=session)
    await db.inventory_transactions.insert_one(txn_doc, session=session)

    from .billing import reconcile_materials, calc_profit
    billing = await db.billing.find_one({"job_id": job_id}, session=session)
    if billing:
        usage = await db.job_inventory_usage.find({"job_id": job_id}, session=session).to_list(None)
        corrected = await reconcile_materials(db, billing, usage)
        profit, percentage = calc_profit(corrected["invoice_amount"], corrected.get("collected_amount"),
                                         corrected.get("expense"), corrected["material_amount"])
        await db.billing.update_one({"billing_id": billing["billing_id"]}, {"$set": {
            "material_amount": corrected["material_amount"], "service_amount": corrected["service_amount"],
            "invoice_amount": corrected["invoice_amount"], "profit": profit, "profit_percentage": percentage,
            **billing_history(billing, corrected),
            **({key: corrected[key] for key in ("material_gross_amount", "service_gross_amount", "amc_product_discount", "amc_service_waiver")}
               if corrected.get("amc_benefits") else {}),
        }}, session=session)

    verified_item = {
        **merged_data,
        "model_number": model_number or None,
        "serial_number": serial_number or None,
        "verification_status": "verified",
        "verified_by_user_id": current_user["user_id"],
        "verified_at": now_str,
        "inventory_item_id": item_doc_id,
        "barcode": barcode,
    }

    updated_manual_items = []
    replaced = False
    for item in manual_items:
        if isinstance(item, dict) and item.get("manual_item_id") == manual_item_id:
            updated_manual_items.append(verified_item)
            replaced = True
        else:
            updated_manual_items.append(item)
    if not replaced:
        updated_manual_items.append(verified_item)

    await db.daily_updates.update_one(
        {"update_id": update_id},
        {"$set": {"manual_inventory_items": updated_manual_items}},
        session=session,
    )

    return {"message": "Manual inventory verified and recorded", "item": verified_item}


def _fmt(u: dict) -> dict:
    return {
        "update_id": u.get("update_id") or str(u.get("_id", "")),
        "update_time": u.get("update_time") or u.get("created_at") or now_ist_str(),
        "job_id": u.get("job_id", ""),
        "assigned_staff_id": u.get("assigned_staff_id") or u.get("technician_id") or "",
        "staff_name": u.get("staff_name") or u.get("technician_name") or "Technician",
        "work_type": u.get("work_type"),
        "status": u.get("status", "in_progress"),
        "work_event": u.get("work_event"),
        "location": u.get("location"),
        "visit_notes": u.get("visit_notes"),
        "issues_faced": u.get("issues_faced"),
        "learning_notes": u.get("learning_notes"),
        "learning_category": u.get("learning_category"),
        "doubt_status": u.get("doubt_status") or ("open" if u.get("issues_faced") else "resolved"),
        "admin_reply": u.get("admin_reply"),
        "replied_at": u.get("replied_at"),
        "replied_by": u.get("replied_by"),
        "team_sop": u.get("team_sop", False),
        "site_visit_required": u.get("site_visit_required", False),
        "expense": u.get("expense", 0.0),
        "service_charge": u.get("service_charge", u.get("service_bill", 0.0)),
        "service_bill": u.get("service_bill", 0.0),
        "collected_amount": u.get("collected_amount", 0.0),
        "invoice": u.get("invoice"),
        "invoice_amount": u.get("invoice_amount", u.get("service_bill", 0.0)),
        "inventory_used": u.get("inventory_used", []),
        "manual_inventory_items": _normalize_manual_items(u.get("manual_inventory_items", [])),
    }
