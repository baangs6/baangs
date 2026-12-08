from fastapi import APIRouter, HTTPException, Depends, Query
from typing import List, Optional
import re
from uuid import uuid4
from ..models.customer import BranchCreate, CustomerBranch, CustomerCreate, CustomerUpdate, CustomerResponse
from ..auth.utils import require_admin, require_admin_or_manager, require_any
from ..database import get_db
from ..utils.id_generator import generate_customer_id, make_customer_key
from ..utils.timezone import now_ist_str, today_ist_str
from ..utils.warranty import warranty_details

router = APIRouter(prefix="/customers", tags=["Customers"])


@router.post("/{customer_id}/branches", response_model=CustomerBranch, status_code=201)
async def add_branch(customer_id: str, data: BranchCreate, _=Depends(require_admin)):
    branch = {**data.model_dump(), "name": data.name.strip(), "location": data.location.strip(), "branch_id": uuid4().hex}
    if not branch["name"] or not branch["location"]:
        raise HTTPException(400, "Branch name and service address are required")
    db = get_db()
    result = await db.customers.update_one(
        {"customer_id": customer_id, "branches.99": {"$exists": False}},
        {"$push": {"branches": branch}},
    )
    if not result.matched_count:
        if not await db.customers.find_one({"customer_id": customer_id}):
            raise HTTPException(404, "Customer not found")
        raise HTTPException(409, "Customer branch limit reached")
    return branch


def _format_customer(c: dict) -> dict:
    return {
        "customer_id": c["customer_id"],
        "branches": c.get("branches") or [],
        "customer_name": c["customer_name"],
        "nickname": c.get("nickname") or None,
        "phone_number": c["phone_number"],
        "alternative_phone_number": c.get("alternative_phone_number"),
        "location": c.get("location"),
        "map_location": c.get("map_location"),
        "site_type": c.get("site_type"),
        "first_request_date": c.get("first_request_date"),
        "latest_request_date": c.get("latest_request_date"),
        "total_jobs": c.get("total_jobs", 0),
        "receive_notifications": c.get("receive_notifications", True),
        "customer_key": c["customer_key"],
    }


@router.get("/", response_model=List[CustomerResponse])
async def list_customers(
    search: Optional[str] = Query(None, max_length=200),
    skip: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=1000),
    _=Depends(require_admin_or_manager)
):
    db = get_db()
    query = {}
    if search:
        search = re.escape(search)
        query = {"$or": [
            {"customer_name": {"$regex": search, "$options": "i"}},
            {"nickname": {"$regex": search, "$options": "i"}},
            {"phone_number": {"$regex": search, "$options": "i"}},
            {"location": {"$regex": search, "$options": "i"}},
            {"branches.name": {"$regex": search, "$options": "i"}},
            {"branches.location": {"$regex": search, "$options": "i"}},
        ]}
    customers = await db.customers.find(query).skip(skip).limit(limit).to_list(limit)
    return [_format_customer(c) for c in customers]


@router.post("/", response_model=CustomerResponse)
async def create_or_get_customer(data: CustomerCreate, _=Depends(require_admin)):
    db = get_db()
    customer_key = make_customer_key(data.phone_number, data.customer_name)

    existing = await db.customers.find_one({"customer_key": customer_key})
    if existing:
        if data.nickname is not None and data.nickname.strip() != (existing.get("nickname") or ""):
            nickname = data.nickname.strip()
            await db.customers.update_one({"customer_id": existing["customer_id"]}, {"$set": {"nickname": nickname}})
            await db.jobs.update_many({"customer_id": existing["customer_id"]}, {"$set": {"customer_nickname": nickname}})
            existing["nickname"] = nickname
        return _format_customer(existing)

    customer_doc = {
        "customer_id": generate_customer_id(),
        "customer_name": data.customer_name,
        "nickname": (data.nickname or "").strip(),
        "phone_number": data.phone_number,
        "alternative_phone_number": data.alternative_phone_number,
        "location": data.location,
        "map_location": data.map_location,
        "site_type": data.site_type,
        "first_request_date": today_ist_str(),
        "latest_request_date": today_ist_str(),
        "total_jobs": 0,
        "receive_notifications": data.receive_notifications if data.receive_notifications is not None else True,
        "customer_key": customer_key,
    }
    await db.customers.insert_one(customer_doc)
    return _format_customer(customer_doc)


@router.get("/{customer_id}", response_model=CustomerResponse)
async def get_customer(customer_id: str, _=Depends(require_admin_or_manager)):
    db = get_db()
    c = await db.customers.find_one({"customer_id": customer_id})
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    return _format_customer(c)


@router.get("/{customer_id}/jobs")
async def get_customer_jobs(customer_id: str, _=Depends(require_admin_or_manager)):
    db = get_db()
    jobs = await db.jobs.find({"customer_id": customer_id}).to_list(200)
    return [{"job_id": j["job_id"], "branch_name": j.get("branch_name"), "branch_id": j.get("branch_id"), "work_type": j["work_type"], "status": j["status"],
             "service_request_date": j["service_request_date"], "priority": j["priority"]}
            for j in jobs]


@router.get("/{customer_id}/warranty")
async def get_customer_warranty(customer_id: str, _=Depends(require_admin_or_manager)):
    db = get_db()
    if not await db.customers.find_one({"customer_id": customer_id}):
        raise HTTPException(status_code=404, detail="Customer not found")
    jobs = await db.jobs.find({"customer_id": customer_id}).to_list(None)
    job_map = {job["job_id"]: job for job in jobs}
    job_ids = list(job_map)
    bills = await db.billing.find({"job_id": {"$in": job_ids}}).to_list(None)
    bill_dates = {bill["job_id"]: bill.get("complete_date") for bill in bills}
    updates = await db.daily_updates.find({"job_id": {"$in": job_ids}}).to_list(None)
    completion_dates = {}
    for update in updates:
        if update.get("status") == "complete" and update.get("update_time"):
            job_id = update["job_id"]
            completion_dates[job_id] = max(completion_dates.get(job_id, ""), update["update_time"])
    usages = await db.job_inventory_usage.find({"job_id": {"$in": job_ids}}).to_list(None)
    for update in updates:
        for index, item in enumerate(update.get("manual_inventory_items") or []):
            if item.get("verification_status") != "verified":
                usages.append({**item, "_id": item.get("manual_item_id") or f"{update['update_id']}-{index}", "job_id": update["job_id"]})
    products = []
    for usage in usages:
        job = job_map[usage["job_id"]]
        completed_at = None
        if job.get("status") == "complete":
            completed_at = job.get("work_ended_at") or completion_dates.get(job["job_id"]) or bill_dates.get(job["job_id"])
        products.append({"usage_id": str(usage["_id"]), "job_id": job["job_id"],
                         "item_name": usage.get("item_name"), "model_number": usage.get("model_number"),
                         "serial_number": usage.get("serial_number"), "quantity_used": usage.get("quantity_used"),
                         **warranty_details(completed_at, usage.get("warranty_years"))})
    return products


@router.put("/{customer_id}", response_model=CustomerResponse)
async def update_customer(customer_id: str, data: CustomerUpdate, _=Depends(require_admin)):
    db = get_db()
    update_data = {k: v for k, v in data.model_dump().items() if v is not None}
    if "nickname" in update_data:
        update_data["nickname"] = update_data["nickname"].strip()
    if "phone_number" in update_data:
        # Recalculate customer_key
        customer = await db.customers.find_one({"customer_id": customer_id})
        if customer:
            update_data["customer_key"] = make_customer_key(
                update_data.get("phone_number", customer["phone_number"]),
                update_data.get("customer_name", customer["customer_name"])
            )
    result = await db.customers.find_one_and_update(
        {"customer_id": customer_id},
        {"$set": update_data},
        return_document=True
    )
    if not result:
        raise HTTPException(status_code=404, detail="Customer not found")
    if "nickname" in update_data:
        await db.jobs.update_many({"customer_id": customer_id}, {"$set": {"customer_nickname": update_data["nickname"]}})
    return _format_customer(result)


@router.delete("/{customer_id}")
async def delete_customer(customer_id: str, _=Depends(require_admin)):
    db = get_db()
    existing = await db.customers.find_one({"customer_id": customer_id})
    if not existing:
        raise HTTPException(status_code=404, detail="Customer not found")

    linked_jobs = await db.jobs.count_documents({"customer_id": customer_id})
    if linked_jobs > 0:
        raise HTTPException(status_code=400, detail="Cannot delete customer with existing jobs")

    result = await db.customers.delete_one({"customer_id": customer_id})
    if result.deleted_count == 0:
        raise HTTPException(status_code=404, detail="Customer not found")
    return {"message": "Customer deleted", "customer_id": customer_id}
