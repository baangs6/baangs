import re

from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError


def catalog_serials(stock):
    values = stock.get("serial_numbers") or (stock.get("serial_number") or "").split(",")
    return {value.strip().casefold(): value.strip() for value in values if value.strip()}


def quarantined_serials(stock):
    return {serial.casefold() for row in stock.get("quarantine", []) for serial in row.get("serial_numbers", [])}


def validate_serial(stock, serial, quantity):
    known = catalog_serials(stock)
    key = (serial or "").strip().casefold()
    if key in quarantined_serials(stock):
        raise HTTPException(409, "This serial is quarantined and cannot be issued")
    if not key and not known:
        return None
    if not key or key not in known:
        raise HTTPException(400, "Select a serial number recorded in stock for this product")
    if quantity != 1:
        raise HTTPException(400, "A serialized product must have quantity 1")
    return known[key]


async def ensure_serial_unissued(db, session, model, barcode, serial, *, exclude_job=None, check_quarantine=False):
    if not serial:
        return
    model = (model or "").strip()
    identity = {"model": model.casefold()} if model else {"barcode": barcode}
    try:
        await db.inventory_serial_locks.update_one(
            {"_id": {**identity, "serial": serial.casefold()}}, {"$inc": {"revision": 1}}, upsert=True, session=session,
        )
    except DuplicateKeyError:
        raise HTTPException(409, "Serial stock changed. Refresh and retry.")
    query = {"serial_number": {"$regex": f"^{re.escape(serial)}$", "$options": "i"}}
    query["$or"] = [{"barcode": barcode}]
    if model:
        query["$or"].append({"model_number": {"$regex": f"^{re.escape(model)}$", "$options": "i"}})
    if exclude_job is not None:
        query["job_id"] = {"$ne": exclude_job}
    if await db.job_inventory_usage.find_one(query, session=session):
        raise HTTPException(409, "This serial number has already been issued to a job")
    if check_quarantine and await db.inventory.find_one({
        "$or": query["$or"], "quarantine.serial_numbers": query["serial_number"],
    }, session=session):
        raise HTTPException(409, "This serial number is quarantined")
