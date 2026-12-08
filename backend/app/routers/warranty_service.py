from datetime import date
import re
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from typing import Literal

from ..auth.utils import require_admin
from ..database import get_db
from ..utils.inventory_writes import inventory_transaction
from ..utils.timezone import now_ist_str, today_ist_str

router = APIRouter(prefix="/inventory/warranty-service", tags=["Warranty Service"])
TRANSITIONS = {
    "awaiting_dispatch": {"sent"},
    "sent": {"under_service", "ready", "received"},
    "under_service": {"ready", "received"},
    "ready": {"received"},
    "received": {"closed"},
    "closed": set(),
}


class CaseCreate(BaseModel):
    serial: str = Field(min_length=1, max_length=256)
    barcode: str | None = Field(None, max_length=128)
    job_id: str | None = Field(None, max_length=128)
    supplier: str = Field(min_length=1, max_length=200)
    fault: str = Field(min_length=1, max_length=1000)
    follow_up: date | None = None


class CaseUpdate(BaseModel):
    revision: int = Field(ge=0)
    status: Literal["awaiting_dispatch", "sent", "under_service", "ready", "received", "closed"]
    reference: str = Field(default="", max_length=150)
    tracking: str = Field(default="", max_length=150)
    follow_up: date | None = None
    outcome: Literal["repaired", "replaced", "rejected", "credited"] | None = None
    replacement_serial: str = Field(default="", max_length=256)
    note: str = Field(default="", max_length=1000)


def validate_update(case, data):
    if case["status"] == "closed" or (data.status != case["status"] and data.status not in TRANSITIONS[case["status"]]):
        raise HTTPException(409, "Select the next warranty stage")
    if data.status in {"received", "closed"}:
        if not data.outcome:
            raise HTTPException(400, "Select the supplier outcome")
        if data.outcome == "replaced" and (not data.replacement_serial.strip() or data.replacement_serial.strip().casefold() == case["serial"].casefold()):
            raise HTTPException(400, "Enter a different replacement serial number")
    elif data.outcome or data.replacement_serial.strip():
        raise HTTPException(400, "Record the outcome when the supplier finishes the case")
    if data.status == "closed" and not data.note.strip():
        raise HTTPException(400, "Record the inspection and final handover or credit before closing")


def serial_filter(serial):
    return {"$regex": f"^{re.escape(serial)}$", "$options": "i"}


@router.get("/lookup")
async def lookup(serial: str = Query(min_length=1, max_length=256), _=Depends(require_admin)):
    if not serial.strip():
        raise HTTPException(400, "Enter a serial number")
    db = get_db()
    pattern = serial_filter(serial.strip())
    stock = await db.inventory.find({"quarantine.serial_numbers": pattern}, {"_id": 0, "barcode": 1, "item_name": 1, "supplier": 1}).limit(30).to_list(30)
    usages = await db.job_inventory_usage.find({"serial_number": pattern}, {"_id": 0, "barcode": 1, "item_name": 1, "job_id": 1, "warranty_years": 1}).limit(30).to_list(30)
    receipts = await db.inventory_receipts.find({"lines.serial_numbers": pattern}, {"_id": 0, "receipt_id": 1, "invoice_number": 1, "supplier": 1}).sort("created_at", -1).limit(15).to_list(15)
    return {"stock": stock, "jobs": usages, "receipts": receipts}


@router.get("/")
async def list_cases(skip: int = Query(0, ge=0), _=Depends(require_admin)):
    return await get_db().warranty_service.find({}, {"_id": 0, "active_serial": 0}).sort([("updated_at", -1), ("case_id", -1)]).skip(skip).limit(50).to_list(50)


@router.post("/", status_code=201)
async def create_case(data: CaseCreate, user=Depends(require_admin)):
    db = get_db()
    serial, supplier, fault = data.serial.strip(), data.supplier.strip(), data.fault.strip()
    if not all((serial, supplier, fault)) or not data.barcode:
        raise HTTPException(400, "Select a product and enter the serial, supplier and fault")

    async def save(session):
        job, batch_id = None, None
        pattern = serial_filter(serial)
        if data.job_id:
            job = await db.jobs.find_one({"job_id": data.job_id}, session=session)
            item = await db.job_inventory_usage.find_one({"job_id": data.job_id, "barcode": data.barcode, "serial_number": pattern}, session=session)
        else:
            item = await db.inventory.find_one({"barcode": data.barcode, "status": "active", "quarantine.serial_numbers": pattern}, session=session)
            if item:
                batch_id = next(row["id"] for row in item["quarantine"] if any(value.casefold() == serial.casefold() for value in row["serial_numbers"]))
                await db.inventory.update_one({"_id": item["_id"]}, {"$inc": {"warranty_revision": 1}}, session=session)
        if not item or (data.job_id and not job):
            raise HTTPException(400, "Select this serial from an existing job or quarantine batch")
        receipt = await db.inventory_receipts.find_one({"lines": {"$elemMatch": {"barcode": data.barcode, "serial_numbers": pattern}}}, sort=[("created_at", -1)], session=session)
        now = now_ist_str()
        case_id = uuid4().hex
        identity = serial.casefold()
        if await db.warranty_service.find_one({"active_serial": identity}, session=session):
            raise HTTPException(409, "This serial already has an open warranty case")
        row = {"_id": case_id, "case_id": f"WR-{case_id[:10].upper()}", "active_serial": identity,
               "serial": serial, "barcode": data.barcode, "item_name": item.get("item_name"), "supplier": supplier, "fault": fault,
               "job_id": data.job_id, "customer_name": (job or {}).get("customer_name"), "branch_name": (job or {}).get("branch_name"),
               "quarantine_id": batch_id, "receipt_id": (receipt or {}).get("receipt_id"), "invoice_number": (receipt or {}).get("invoice_number"),
               "warranty_years": item.get("warranty_years"), "follow_up": data.follow_up.isoformat() if data.follow_up else None,
               "status": "awaiting_dispatch", "revision": 0, "updated_at": now, "created_at": now,
               "history": [{"status": "awaiting_dispatch", "at": now, "by": user["user_id"]}]}
        await db.warranty_service.insert_one(row, session=session)
        return {key: value for key, value in row.items() if key not in {"_id", "active_serial"}}
    return await inventory_transaction(db, save)


@router.patch("/{case_id}")
async def update_case(case_id: str, data: CaseUpdate, user=Depends(require_admin)):
    db = get_db()
    query = {"case_id": case_id, "revision": data.revision}
    case = await db.warranty_service.find_one(query)
    if not case:
        raise HTTPException(409, "Case changed. Reload and retry.")
    validate_update(case, data)
    now = now_ist_str()
    fields = data.model_dump(mode="json", exclude={"revision", "note"})
    fields["updated_at"] = now
    if data.status == "sent" and not case.get("sent_date"):
        fields["sent_date"] = today_ist_str()
    event = {"status": data.status, "at": now, "by": user["user_id"], "note": data.note.strip()}
    changes = {"$set": fields, "$inc": {"revision": 1}, "$push": {"history": event}}
    if data.status == "closed":
        changes["$unset"] = {"active_serial": ""}
    result = await db.warranty_service.find_one_and_update(query, changes, projection={"_id": 0, "active_serial": 0}, return_document=True)
    if not result:
        raise HTTPException(409, "Case changed. Reload and retry.")
    return result
