from fastapi import APIRouter, HTTPException, Depends, Query, UploadFile, File
from typing import List, Dict, Any
import re
import csv
import io
from pydantic import ValidationError
from pymongo.errors import OperationFailure
from ..models.inventory import (
    InventoryItemCreate,
    InventoryItemUpdate,
    InventoryItemInDB,
    InventoryItemTechResponse,
    InventoryItemSalesResponse,
    InventoryTransaction,
    TransactionType,
    InventoryStatus,
    InventoryAdjustmentRequest
)
from ..auth.utils import require_admin, require_any, require_admin_or_manager, get_current_user
from ..database import get_db, get_db_mode
from ..utils.inventory_serials import catalog_serials, ensure_serial_unissued, quarantined_serials
from ..utils.inventory_costs import unit_stock_cost
from ..utils.inventory_writes import inventory_transaction, next_inventory_barcode
from .inventory_controls import available_serials, stock_valuation
from ..utils.id_generator import generate_inventory_item_id, generate_transaction_id
from ..utils.timezone import now_ist_str

router = APIRouter(prefix="/inventory", tags=["Inventory"])


@router.get('/{barcode}/price-history')
async def price_history(barcode: str, _=Depends(require_admin_or_manager)):
    db = get_db()
    item = await db.inventory.find_one({'barcode': barcode})
    if not item:
        raise HTTPException(404, 'Item not found')
    sales = await db.job_inventory_usage.find({'barcode': barcode, 'unit_selling_price': {'$ne': None}}).sort('usage_datetime', -1).limit(3).to_list(3)
    purchases = await db.inventory_transactions.find({'barcode': barcode,
        'transaction_type': {'$in': ['stock_added', 'opening_stock', 'STOCK_IN']},
        'purchase_price': {'$ne': None}}).sort('transaction_datetime', -1).limit(3).to_list(3)
    return {'barcode': barcode, 'current_selling_price': item.get('selling_price'),
        'current_purchase_price': item.get('purchase_price'),
        'selling': [{'date': r.get('usage_datetime'), 'price': r['unit_selling_price'], 'reference': r.get('job_id')} for r in sales],
        'purchase': [{'date': r.get('transaction_datetime'), 'price': r['purchase_price'], 'reference': r.get('remarks') or r['transaction_type']} for r in purchases]}


@router.get("/", response_model=List[Any])
async def get_inventory(current_user: dict = Depends(get_current_user), available_only: bool = False):
    db = get_db()
    items = await db.inventory.find({"status": InventoryStatus.ACTIVE}).to_list(1000)
    
    result = []
    for item in items:
        try:
            if available_only:
                if item.get("current_quantity", 0) <= 0:
                    continue
                serials = list((await available_serials(db, item)).values())
                if catalog_serials(item) and not serials:
                    continue
                item.update(serial_numbers=serials, serial_number=", ".join(serials) or None)
            # Format id for response
            item["_id"] = str(item.get("_id", item.get("barcode")))
            # Provide defaults for fields that may be missing in older documents
            item.setdefault("model_number", "")
            item.setdefault("unit_type", "Pcs")
            item.setdefault("category", "General")
            
            if current_user["role"] == "technician":
                result.append(InventoryItemTechResponse(**item).dict(by_alias=True))
            elif current_user["role"] == "sales":
                result.append(InventoryItemSalesResponse(**item).dict(by_alias=True))
            else:
                result.append(InventoryItemInDB(**item).dict(by_alias=True))
        except Exception as e:
            # Skip documents with missing/invalid fields (e.g. legacy data)
            print(f"[inventory] Skipping invalid document {item.get('barcode', '?')}: {e}")
            continue
            
    return result


@router.get("/summary")
async def get_summary(current_user: dict = Depends(require_admin)):
    db = get_db()
    
    pipeline = [
        {"$match": {"status": "active"}},
        {"$group": {
            "_id": None,
            "total_items": {"$sum": 1},
            "total_selling_value": {"$sum": {"$multiply": ["$current_quantity", "$selling_price"]}},
            "total_quantity": {"$sum": "$current_quantity"}
        }}
    ]
    summary_cursor = db.inventory.aggregate(pipeline)
    summary_list = await summary_cursor.to_list(1)
    
    totals = summary_list[0] if summary_list else {
        "total_items": 0, "total_selling_value": 0, "total_quantity": 0
    }
    
    # Low stock
    low_stock = await db.inventory.aggregate([
        {"$match": {
            "status": "active",
            "$expr": { "$lte": [ "$current_quantity", "$minimum_stock_level" ] }
        }},
        {"$count": "count"}
    ]).to_list(1)
    low_stock_count = low_stock[0]["count"] if low_stock else 0
    
    # Last update
    last_txn = await db.inventory_transactions.find().sort("transaction_datetime", -1).limit(1).to_list(1)
    last_update = last_txn[0]["transaction_datetime"] if last_txn else None
    values = await stock_valuation(db)

    return {
        "total_items": totals["total_items"],
        "total_quantity": totals["total_quantity"],
        "total_purchase_value": values["verified_value"],
        "unverified_cost_items": values["unverified_items"],
        "total_selling_value": totals["total_selling_value"],
        "low_stock_count": low_stock_count,
        "last_update": last_update
    }


@router.get("/transactions")
async def get_transactions(limit: int = Query(100, ge=1, le=1000), current_user: dict = Depends(require_admin)):
    db = get_db()
    txns = await db.inventory_transactions.find().sort("transaction_datetime", -1).limit(limit).to_list(limit)
    res = []
    for t in txns:
        t["_id"] = str(t["_id"])
        staff_id = t.get("linked_technician_id") or t.get("staff_id")
        if staff_id:
            staff = await db.staff.find_one({"staff_id": staff_id})
            t["staff_name"] = (staff or {}).get("full_name") or (staff or {}).get("name") or staff_id
        res.append(t)
    return res


@router.get("/search")
async def search_item(
    model_number: str | None = Query(None),
    serial_number: str | None = Query(None),
    current_user: dict = Depends(get_current_user),
    available_only: bool = False,
):
    db = get_db()

    model = (model_number or "").strip()
    serial = (serial_number or "").strip()
    if not model and not serial:
        raise HTTPException(status_code=400, detail="Enter model number or serial number")

    query: dict[str, Any] = {"status": InventoryStatus.ACTIVE}
    if model:
        search_regex = re.escape(model)
        query["$or"] = [
            {"model_number": {"$regex": search_regex, "$options": "i"}},
            {"item_name": {"$regex": search_regex, "$options": "i"}},
            {"barcode": {"$regex": f"^{search_regex}$", "$options": "i"}},
        ]
    if serial:
        serial_regex = f"(^|\\s*,\\s*){re.escape(serial)}(\\s*,\\s*|$)"
        serial_query = [
            {"serial_number": {"$regex": serial_regex, "$options": "i"}},
            {"serial_numbers": {"$regex": f"^{re.escape(serial)}$", "$options": "i"}},
        ]
        if "$or" in query:
            query["$and"] = [{"$or": query.pop("$or")}, {"$or": serial_query}]
        else:
            query["$or"] = serial_query

    items = await db.inventory.find(query).limit(20).to_list(20)
    if available_only:
        available_items = []
        for item in items:
            if item.get("current_quantity", 0) <= 0:
                continue
            available = await available_serials(db, item)
            if (serial and serial.casefold() not in available) or (catalog_serials(item) and not available):
                continue
            serials = list(available.values())
            available_items.append({**item, "serial_numbers": serials, "serial_number": ", ".join(serials) or None})
        items = available_items
    if not items:
        if serial and not model:
            raise HTTPException(status_code=404, detail="No inventory found for this serial number")
        raise HTTPException(status_code=404, detail="No inventory found for the entered details")

    def fmt(item: dict):
        item["_id"] = str(item.get("_id", item.get("barcode")))
        item.setdefault("model_number", "")
        item.setdefault("unit_type", "Pcs")
        item.setdefault("category", "General")
        if current_user["role"] == "technician":
            return InventoryItemTechResponse(**item).dict(by_alias=True)
        if current_user["role"] == "sales":
            return InventoryItemSalesResponse(**item).dict(by_alias=True)
        return InventoryItemInDB(**item).dict(by_alias=True)

    result = [fmt(item) for item in items]
    if len(result) == 1:
        return result[0]
    return {"matches": result}


@router.get("/{barcode}")
async def get_item(barcode: str, current_user: dict = Depends(get_current_user)):
    if len(barcode) > 128:
        raise HTTPException(status_code=400, detail="Item lookup is too long")
    db = get_db()
    # Primary lookup by exact barcode, then fallback to model/serial/name.
    item = await db.inventory.find_one({"barcode": barcode, "status": InventoryStatus.ACTIVE})
    if not item:
        literal = re.escape(barcode)
        fallback_query = {
            "status": InventoryStatus.ACTIVE,
            "$or": [
                {"model_number": {"$regex": f"^{literal}$", "$options": "i"}},
                {"serial_number": {"$regex": literal, "$options": "i"}},
                {"item_name": {"$regex": f"^{literal}$", "$options": "i"}},
            ],
        }
        item = await db.inventory.find_one(fallback_query)
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
        
    item["_id"] = str(item.get("_id", item.get("barcode")))
    
    if current_user["role"] == "technician":
        return InventoryItemTechResponse(**item).dict(by_alias=True)
    if current_user["role"] == "sales":
        return InventoryItemSalesResponse(**item).dict(by_alias=True)
    return InventoryItemInDB(**item).dict(by_alias=True)


@router.post("/", response_model=InventoryItemInDB)
async def create_item(data: InventoryItemCreate, current_user: dict = Depends(require_admin)):
    db = get_db()
    return await inventory_transaction(db, lambda session: _create_opening_stock(db, session, data, current_user))


async def _create_opening_stock(db, session, data, user):
    barcode = await next_inventory_barcode(db, session, data.barcode)
    item_id = generate_inventory_item_id()
    item_doc = data.model_dump()
    serials = catalog_serials(item_doc)
    raw_serials = item_doc.get("serial_numbers") or (item_doc.get("serial_number") or "").split(",")
    if len(serials) != sum(bool(serial.strip()) for serial in raw_serials) or (serials and len(serials) != data.opening_quantity):
        raise HTTPException(400, "Opening quantity must match the number of serials")
    for serial in sorted(serials.values(), key=str.casefold):
        await ensure_serial_unissued(db, session, data.model_number, barcode, serial, check_quarantine=True)
    item_doc.update(serial_numbers=list(serials.values()), serial_number=", ".join(serials.values()) or None)
    item_doc["_id"] = item_id
    item_doc["barcode"] = barcode 
    
    item_doc["current_quantity"] = data.opening_quantity
    item_doc["created_at"] = now_ist_str()
    item_doc["updated_at"] = now_ist_str()
    
    await db.inventory.insert_one(item_doc, session=session)
    
    # Create opening stock transaction
    txn = {
        "_id": generate_transaction_id(),
        "inventory_item_id": item_id,
        "barcode": barcode,
        "serial_number": item_doc.get("serial_number"),
        "transaction_type": TransactionType.OPENING_STOCK,
        "quantity_changed": data.opening_quantity,
        "balance_after_transaction": data.opening_quantity,
        "done_by_user_id": user["user_id"],
        "transaction_datetime": now_ist_str(),
        "remarks": "Opening stock",
        "purchase_price": item_doc.get("purchase_price", 0),
        "selling_price": item_doc.get("selling_price", 0)
    }
    await db.inventory_transactions.insert_one(txn, session=session)
    
    return item_doc


@router.post("/bulk", response_model=Dict[str, Any])
async def bulk_upload_items(items: List[InventoryItemCreate], current_user: dict = Depends(require_admin)):
    success_count = 0
    errors = []
    
    for idx, data in enumerate(items):
        try:
            await create_item(data, current_user)
            success_count += 1
        except HTTPException as exc:
            if exc.status_code >= 500:
                raise
            errors.append({"index": idx, "barcode": data.barcode, "error": exc.detail})
        
    return {"success": success_count, "errors": errors}


@router.post("/import-csv")
async def import_inventory_csv(file: UploadFile = File(...), current_user: dict = Depends(require_admin)):
    content = await file.read(2 * 1024 * 1024 + 1)
    if len(content) > 2 * 1024 * 1024:
        raise HTTPException(400, "CSV file must be at most 2 MB")
    try:
        reader = csv.DictReader(io.StringIO(content.decode("utf-8-sig")), strict=True)
        if not {"item_name", "model_number"}.issubset(reader.fieldnames or []):
            raise HTTPException(400, "CSV requires item_name and model_number headers")
        entries = []
        for index, row in enumerate(reader):
            if index >= 1000:
                raise HTTPException(400, "Import at most 1,000 items at a time")
            if None in row:
                raise HTTPException(400, f"Malformed CSV row {index + 2}")
            values = {k: v for k, v in row.items() if v not in (None, "")}
            values.setdefault("unit_type", "Pcs")
            values["serial_numbers"] = [s.strip() for s in (values.get("serial_numbers") or values.get("serial_number") or "").split("|") if s.strip()]
            values["serial_number"] = ", ".join(values["serial_numbers"])
            entries.append(InventoryItemCreate(**values))
        if not entries:
            raise HTTPException(400, "CSV has no item rows")
    except (UnicodeDecodeError, csv.Error, ValidationError, TypeError, ValueError) as exc:
        raise HTTPException(400, "Invalid CSV data. Check numeric fields and the template.") from exc
    return await bulk_upload_items(entries, current_user)


@router.put("/{barcode}", response_model=InventoryItemInDB)
async def update_item(barcode: str, data: InventoryItemUpdate, current_user: dict = Depends(require_admin)):
    db = get_db()
    item = await db.inventory.find_one({"barcode": barcode})
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")

    update_data = data.dict(exclude_unset=True)
    if catalog_serials({**item, **update_data}) != catalog_serials(item):
        raise HTTPException(409, "Change serial numbers through Stock Control or a stock movement")
    for key in ("serial_numbers", "serial_number", "status"):
        update_data.pop(key, None)
    update_data["updated_at"] = now_ist_str()
    
    result = await db.inventory.update_one({"barcode": barcode, "updated_at": item.get("updated_at")}, {"$set": update_data})
    if not result.matched_count:
        raise HTTPException(409, "Stock changed. Reload the item and retry.")
    
    updated_item = await db.inventory.find_one({"barcode": barcode})
    updated_item["_id"] = str(updated_item["_id"])
    return updated_item


@router.delete("/{barcode}")
async def deactivate_item(barcode: str, current_user: dict = Depends(require_admin)):
    db = get_db()
    item = await db.inventory.find_one({"barcode": barcode})
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")

    if item.get("current_quantity", 0) != 0 or item.get("quarantine"):
        raise HTTPException(409, "Reconcile or move available and quarantined stock before deactivating this item")
    result = await db.inventory.update_one(
        {"barcode": barcode, "current_quantity": item.get("current_quantity"), "updated_at": item.get("updated_at"),
         "quarantine": item.get("quarantine")},
        {"$set": {"status": InventoryStatus.INACTIVE, "updated_at": now_ist_str()}}
    )
    if not result.matched_count:
        raise HTTPException(409, "Stock changed. Reload before deactivating.")
    return {"message": "Item deactivated successfully"}


@router.post("/{barcode}/adjust", response_model=Dict[str, Any])
async def adjust_stock(barcode: str, data: InventoryAdjustmentRequest, current_user: dict = Depends(require_admin)):
    if get_db_mode() != "mongo":
        raise HTTPException(503, "Stock adjustments require transactional MongoDB")
    db = get_db()
    try:
        async with await db.client.start_session() as session:
            return await session.with_transaction(
                lambda active: _adjust_stock(db, active, barcode, data.model_dump(), current_user)
            )
    except OperationFailure as exc:
        if exc.code == 20:
            raise HTTPException(503, "Stock adjustments require a MongoDB replica set or sharded cluster") from exc
        raise


async def _adjust_stock(db, session, barcode, data, current_user):
    item = await db.inventory.find_one({"barcode": barcode}, session=session)
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
    if item.get("status") != "active":
        raise HTTPException(400, "Only active inventory can be adjusted")
        
    quantity_changed = data["quantity_changed"]
    if not quantity_changed:
        raise HTTPException(400, "Quantity cannot be zero")
    kind = data.get("transaction_type")
    if (kind in {"STOCK_OUT", "stock_used", "STOCK_USED"} and quantity_changed > 0) or (kind in {"STOCK_IN", "stock_added"} and quantity_changed < 0):
        raise HTTPException(400, "Quantity sign does not match movement type")
    serials = [serial.strip() for serial in data["serial_numbers"] if serial.strip()]
    keys = {serial.casefold() for serial in serials}
    known = catalog_serials(item)
    if len(serials) != len(keys) or ((known or serials) and len(serials) != abs(quantity_changed)):
        raise HTTPException(400, "Selected serial count must equal quantity, with no duplicates")
    if quantity_changed < 0 and not keys.issubset(known):
        raise HTTPException(400, "Selected serial is not recorded for this item")
    if quantity_changed > 0 and keys.intersection(known):
        raise HTTPException(400, "Selected serial is already recorded for this item")
    for serial in serials:
        await ensure_serial_unissued(db, session, item.get("model_number"), barcode, serial, check_quarantine=True)
    if quantity_changed < 0:
        serials = [known[serial.casefold()] for serial in serials]
    new_quantity = item["current_quantity"] + quantity_changed
    if new_quantity < 0:
        raise HTTPException(status_code=400, detail="Adjustment would result in negative stock")
        
    fields = {"updated_at": now_ist_str()}
    if quantity_changed > 0 and "receipt_weighted_cost" in item:
        fields["receipt_weighted_cost"] = None
    if serials:
        remaining = [value for key, value in known.items() if quantity_changed > 0 or key not in keys]
        if quantity_changed > 0:
            remaining.extend(serials)
        fields.update(serial_numbers=remaining, serial_number=", ".join(remaining) or None)
        if "receipt_serial_costs" in item:
            fields["receipt_serial_costs"] = [entry for entry in item["receipt_serial_costs"] if entry["serial"].casefold() not in keys]
    result = await db.inventory.find_one_and_update(
        {"barcode": barcode, "current_quantity": item["current_quantity"]},
        {"$inc": {"current_quantity": quantity_changed}, "$set": fields}, return_document=True, session=session,
    )
    if not result:
        raise HTTPException(409, "Stock changed. Refresh the item before retrying.")
    
    # Log transaction
    txn_type = data.get("transaction_type") or (TransactionType.STOCK_ADDED if quantity_changed >= 0 else TransactionType.STOCK_ADJUSTED)
    costs = [unit_stock_cost(item, serial) for serial in serials] if serials else [unit_stock_cost(item)]
    txn = {
        "_id": generate_transaction_id(),
        "inventory_item_id": str(item["_id"]),
        "barcode": barcode,
        "serial_number": ", ".join(serials) if serials else None,
        "serial_numbers": serials,
        "transaction_type": txn_type,
        "purchase_price": (sum(costs) / len(costs) if all(cost is not None for cost in costs) else None) if quantity_changed < 0 else None,
        "selling_price": item.get("selling_price"),
        "quantity_changed": quantity_changed,
        "balance_after_transaction": new_quantity,
        "done_by_user_id": current_user["user_id"],
        "transaction_datetime": now_ist_str(),
        "remarks": data.get("remarks"),
        "project_duration": data.get("project_duration"),
        "project_name": data.get("project_name"),
        "customer_details": data.get("customer_details"),
        "amount_paid": float(data.get("amount_paid", 0)),
        "linked_technician_id": data.get("linked_technician_id") or data.get("staff_id"),
        "linked_job_id": data.get("linked_job_id")
    }
    await db.inventory_transactions.insert_one(txn, session=session)
    
    return {"message": "Stock adjusted successfully", "new_quantity": new_quantity}


@router.get("/reports/stock-summary")
async def get_stock_summary(current_user: dict = Depends(require_admin_or_manager)):
    db = get_db()
    items = await db.inventory.find({"status": "active"}).to_list(None)
    # Calculate transaction totals once. The previous per-item aggregation caused
    # report loading to become progressively slower as inventory grew.
    transaction_totals = await db.inventory_transactions.aggregate([
        {"$match": {"transaction_type": {"$ne": TransactionType.OPENING_STOCK}}},
        {"$group": {"_id": "$barcode", "total_change": {"$sum": "$quantity_changed"}}},
    ]).to_list(None)
    transactions_by_barcode = {
        row.get("_id"): row.get("total_change", 0)
        for row in transaction_totals if row.get("_id")
    }

    # Group by model_number as the unique identifier
    model_map = {}
    for item in items:
        model_num = item.get("model_number") or item.get("barcode", "UNKNOWN")
        total_txns = transactions_by_barcode.get(item.get("barcode"), 0)
        
        if model_num not in model_map:
            model_map[model_num] = {
                "model_number": model_num,
                "item_name": item["item_name"],
                "initial_quantity": 0,
                "total_transactions": 0,
                "current_stock": 0,
                "minimum_stock_level": item.get("minimum_stock_level", 0),
            }
        
        model_map[model_num]["initial_quantity"] += item.get("opening_quantity", 0)
        model_map[model_num]["total_transactions"] += total_txns
        model_map[model_num]["current_stock"] += item.get("current_quantity", 0)
        model_map[model_num]["minimum_stock_level"] = max(model_map[model_num]["minimum_stock_level"], item.get("minimum_stock_level", 0))
    
    report = []
    for data in model_map.values():
        data["low_stock"] = "YES" if data["current_stock"] <= data["minimum_stock_level"] else "NO"
        report.append(data)
    
    return report


@router.get("/reports/sold-details")
async def get_sold_details(current_user: dict = Depends(require_admin_or_manager)):
    db = get_db()
    # "Sold" usually means STOCK_OUT or STOCK_USED where quantity_changed < 0
    # In the images, it shows project/customer details.
    txns = await db.inventory_transactions.find({
        "transaction_type": {"$in": ["STOCK_OUT", "STOCK_USED", "stock_used", "stock_adjusted"]},
        "quantity_changed": {"$lt": 0},
    }).sort("transaction_datetime", -1).to_list(1000)
    
    res = []
    for t in txns:
        t["_id"] = str(t["_id"])
        # Add item details for profit calculation
        item = await db.inventory.find_one({"barcode": t["barcode"]})
        if item:
            t["item_name"] = item["item_name"]
        qty = abs(float(t.get("quantity_changed", 0) or 0))
        t["sold_price"] = t.get("selling_price")
        t["sale_amount"] = float(t.get("amount_paid") or 0) or (round(qty * t["sold_price"], 2) if t["sold_price"] is not None else None)
        staff_id = t.get("linked_technician_id") or t.get("staff_id")
        if staff_id:
            staff = await db.staff.find_one({"staff_id": staff_id})
            t["staff_name"] = (staff or {}).get("full_name") or (staff or {}).get("name") or staff_id
        if not t.get("customer_details") and t.get("linked_job_id"):
            job = await db.jobs.find_one({"job_id": t.get("linked_job_id")})
            if job:
                t["customer_details"] = f"{job.get('customer_name', '')} | {job.get('phone_number', '')} | {job.get('location', '')}".strip(" |")
        res.append(t)
    return res
