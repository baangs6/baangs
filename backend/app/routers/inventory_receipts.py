from datetime import date
import re
from uuid import UUID, uuid4
from typing import Literal

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError, OperationFailure

from ..auth.utils import require_admin
from ..database import get_db, get_db_mode
from ..utils.id_generator import generate_transaction_id
from ..utils.inventory_costs import weighted_cost
from ..utils.inventory_serials import catalog_serials, ensure_serial_unissued
from ..utils.timezone import now_ist_str, today_ist_str
from ..utils.supplier_invoice import invoice_text, parse_invoice
from ..utils.rate_limit import enforce_rate_limit

router = APIRouter(prefix="/inventory/receipts", tags=["Supplier Receipts"])


@router.post("/extract-pdf")
async def extract_receipt_pdf(request: Request, file: UploadFile = File(...), user=Depends(require_admin)):
    await enforce_rate_limit(get_db(), request, "supplier-invoice-pdf", 8, 60, user["user_id"], per_ip=False)
    limit = 5 * 1024 * 1024
    content = await file.read(limit + 1)
    if len(content) > limit or not content.startswith(b"%PDF-"):
        raise HTTPException(400, "Upload a PDF no larger than 5 MB.")
    try:
        return await run_in_threadpool(lambda: parse_invoice(invoice_text(content)))
    except ValueError as exc:
        raise HTTPException(422, "Use an unlocked, readable digital PDF with 1 to 10 pages.") from exc
    except Exception as exc:
        raise HTTPException(422, "Could not read this PDF. Enter the receipt manually.") from exc


class PrintedInvoiceLine(BaseModel):
    description: str = Field(default="", max_length=500)
    printed_unit_rate: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    discount: str = Field(default="", max_length=80)
    tax: str = Field(default="", max_length=80)


class ReceiptLine(BaseModel):
    barcode: str = Field(min_length=1, max_length=128)
    quantity: float = Field(gt=0, le=1000000, allow_inf_nan=False)
    unit_cost: float = Field(ge=0, le=100000000, allow_inf_nan=False)
    verified_opening_unit_cost: float | None = Field(default=None, ge=0, le=100000000, allow_inf_nan=False)
    serial_numbers: list[str] = Field(default_factory=list, max_length=100)
    invoice_details: PrintedInvoiceLine | None = None


class Receipt(BaseModel):
    supplier: str = Field(min_length=1, max_length=200)
    invoice_number: str = Field(min_length=1, max_length=100)
    invoice_date: date
    lines: list[ReceiptLine] = Field(min_length=1, max_length=50)


class SupplierReturn(BaseModel):
    request_id: UUID
    barcode: str = Field(min_length=1, max_length=128)
    quantity: float = Field(gt=0, le=1000000, allow_inf_nan=False)
    serial_numbers: list[str] = Field(default_factory=list, max_length=100)
    condition: Literal["resellable", "defective", "warranty"]
    reason: str = Field(min_length=1, max_length=500)


@router.get("/")
async def list_receipts(_=Depends(require_admin)):
    return await get_db().inventory_receipts.find({}, {"_id": 0}).sort("created_at", -1).limit(100).to_list(100)


async def receive_stock(db, session, receipt, user_id):
    supplier = " ".join(receipt.supplier.split())
    invoice = receipt.invoice_number.strip()
    if not supplier or not invoice:
        raise HTTPException(400, "Supplier and invoice number are required")
    if receipt.invoice_date.isoformat() > today_ist_str():
        raise HTTPException(400, "Invoice date cannot be in the future")
    if len({line.barcode for line in receipt.lines}) != len(receipt.lines):
        raise HTTPException(400, "Enter each product on one receipt line")
    created = now_ist_str()
    doc = {"_id": {"supplier": supplier.casefold(), "invoice": invoice.casefold()},
           "receipt_id": f"RCV-{uuid4().hex[:12].upper()}", "supplier": supplier,
           "invoice_number": invoice, "invoice_date": receipt.invoice_date.isoformat(),
           "created_at": created, "received_by": user_id, "lines": []}
    if await db.inventory_receipts.find_one({"_id": doc["_id"]}, session=session):
        raise HTTPException(409, "This supplier invoice has already been received")
    for line in sorted(receipt.lines, key=lambda entry: entry.barcode):
        stock = await db.inventory.find_one({"barcode": line.barcode, "status": "active"}, session=session)
        if not stock:
            raise HTTPException(400, f"Active inventory item not found: {line.barcode}")
        known = catalog_serials(stock)
        serials = [serial.strip() for serial in line.serial_numbers]
        keys = {serial.casefold() for serial in serials}
        if any(not serial or len(serial) > 256 for serial in serials) or len(keys) != len(serials):
            raise HTTPException(400, f"Invalid or duplicate serial for {line.barcode}")
        if (known or serials or "receipt_serial_costs" in stock) and len(serials) != line.quantity:
            raise HTTPException(400, f"Serial count must match quantity for {line.barcode}")
        if keys.intersection(known):
            raise HTTPException(409, f"A serial is already recorded for {line.barcode}")
        unit_cost = round(line.unit_cost, 2)
        fields = {"purchase_price": unit_cost, "updated_at": created}
        if serials:
            if line.verified_opening_unit_cost is not None:
                raise HTTPException(400, "Opening average cost is only for non-serialized stock")
            for serial in sorted(serials, key=str.casefold):
                await ensure_serial_unissued(db, session, stock.get("model_number"), line.barcode, serial, check_quarantine=True)
            if stock.get("model_number"):
                siblings = await db.inventory.find({
                    "model_number": {"$regex": f"^{re.escape(stock['model_number'])}$", "$options": "i"},
                    "barcode": {"$ne": line.barcode},
                }, session=session).to_list(None)
                if any(keys.intersection(catalog_serials(item)) for item in siblings):
                    raise HTTPException(409, f"A serial is already recorded for model {stock['model_number']}")
            all_serials = [*known.values(), *serials]
            fields.update(serial_numbers=all_serials, serial_number=", ".join(all_serials),
                          receipt_serial_costs=[*stock.get("receipt_serial_costs", []),
                                                *({"serial": serial, "unit_cost": unit_cost} for serial in serials)])
        else:
            if stock["current_quantity"] < 0:
                raise HTTPException(409, f"Reconcile negative stock before receiving {line.barcode}")
            old_cost = stock.get("receipt_weighted_cost")
            if line.verified_opening_unit_cost is not None:
                if old_cost is not None or stock["current_quantity"] <= 0:
                    raise HTTPException(400, "Verified opening cost is only for existing stock without a confirmed average")
                old_cost = line.verified_opening_unit_cost
            fields["receipt_weighted_cost"] = weighted_cost(stock["current_quantity"], old_cost, line.quantity, unit_cost)
        balance = await db.inventory.find_one_and_update(
            {"_id": stock["_id"], "status": "active"}, {"$inc": {"current_quantity": line.quantity}, "$set": fields},
            return_document=True, session=session,
        )
        if not balance:
            raise HTTPException(409, "Stock changed, refresh and retry")
        doc["lines"].append({"barcode": line.barcode, "item_name": stock["item_name"], "quantity": line.quantity,
                             "unit_cost": unit_cost, "serial_numbers": serials,
                             "verified_opening_unit_cost": line.verified_opening_unit_cost})
        if line.invoice_details:
            doc["lines"][-1]["invoice_details"] = line.invoice_details.model_dump()
        await db.inventory_transactions.insert_one({
            "_id": generate_transaction_id(), "inventory_item_id": str(stock["_id"]), "barcode": line.barcode,
            "transaction_type": "stock_added", "quantity_changed": line.quantity, "purchase_price": unit_cost,
            "selling_price": stock.get("selling_price"), "balance_after_transaction": balance["current_quantity"],
            "serial_numbers": serials, "serial_number": ", ".join(serials) or None,
            "linked_receipt_id": doc["receipt_id"], "done_by_user_id": user_id, "transaction_datetime": created,
            "remarks": f"Supplier receipt {invoice}", "customer_details": supplier,
        }, session=session)
    await db.inventory_receipts.insert_one(doc, session=session)
    return {key: value for key, value in doc.items() if key != "_id"}


@router.post("/", status_code=201)
async def create_receipt(receipt: Receipt, user=Depends(require_admin)):
    if get_db_mode() != "mongo":
        raise HTTPException(503, "Supplier receipts require transactional MongoDB")
    db = get_db()
    try:
        async with await db.client.start_session() as session:
            return await session.with_transaction(lambda active: receive_stock(db, active, receipt, user["user_id"]))
    except DuplicateKeyError as exc:
        raise HTTPException(409, "Receipt or stock changed. Check receipt history before retrying.") from exc
    except OperationFailure as exc:
        if exc.code == 20:
            raise HTTPException(503, "Supplier receipts require a MongoDB replica set or sharded cluster") from exc
        raise


async def return_to_supplier(db, session, receipt_id, data, user_id):
    receipt = await db.inventory_receipts.find_one({"receipt_id": receipt_id}, session=session)
    if not receipt:
        raise HTTPException(404, "Supplier receipt not found")
    request_id = str(data.request_id)
    for entry in receipt.get("returns", []):
        if entry.get("request_id") == request_id:
            return entry
    line = next((row for row in receipt["lines"] if row["barcode"] == data.barcode), None)
    if not line:
        raise HTTPException(400, "This item is not on the supplier receipt")
    previous = [row for row in receipt.get("returns", []) if row["barcode"] == data.barcode]
    if round(sum(row["quantity"] for row in previous) + data.quantity, 6) > round(line["quantity"], 6):
        raise HTTPException(409, "Return exceeds the remaining receipt quantity")
    reason = data.reason.strip()
    if not reason:
        raise HTTPException(400, "Enter a return reason")
    stock = await db.inventory.find_one({"barcode": data.barcode}, session=session)
    if not stock or stock["current_quantity"] < data.quantity:
        raise HTTPException(409, "Not enough stock available for this return")
    serials = [serial.strip().casefold() for serial in data.serial_numbers]
    received = {serial.casefold(): serial for serial in line["serial_numbers"]}
    already_returned = {serial.casefold() for row in previous for serial in row["serial_numbers"]}
    known = catalog_serials(stock)
    keys = set(serials)
    if len(serials) != len(keys) or ((received or known or serials) and len(keys) != data.quantity):
        raise HTTPException(400, "Select one receipt serial per unit returned")
    if not keys.issubset(received) or not keys.issubset(known) or keys.intersection(already_returned):
        raise HTTPException(409, "A serial is not available on this receipt for return")
    for key in sorted(keys):
        await ensure_serial_unissued(db, session, stock.get("model_number"), data.barcode, received[key])
    created = now_ist_str()
    fields = {"updated_at": created}
    if keys:
        remaining = [serial for key, serial in known.items() if key not in keys]
        fields.update(serial_numbers=remaining, serial_number=", ".join(remaining) or None,
                      receipt_serial_costs=[row for row in stock.get("receipt_serial_costs", []) if row["serial"].casefold() not in keys])
    balance = await db.inventory.find_one_and_update(
        {"_id": stock["_id"], "current_quantity": {"$gte": data.quantity}},
        {"$inc": {"current_quantity": -data.quantity}, "$set": fields}, return_document=True, session=session,
    )
    if not balance:
        raise HTTPException(409, "Stock changed, refresh and retry")
    returned = {"return_id": f"SRT-{uuid4().hex[:12].upper()}", "request_id": request_id, "barcode": data.barcode, "quantity": data.quantity,
                "serial_numbers": [received[key] for key in serials], "condition": data.condition,
                "reason": reason, "returned_by": user_id, "created_at": created}
    await db.inventory_receipts.update_one({"_id": receipt["_id"]}, {"$push": {"returns": returned}}, session=session)
    await db.inventory_transactions.insert_one({
        "_id": generate_transaction_id(), "inventory_item_id": str(stock["_id"]), "barcode": data.barcode,
        "transaction_type": "supplier_return", "quantity_changed": -data.quantity,
        "balance_after_transaction": balance["current_quantity"], "purchase_price": line["unit_cost"],
        "serial_number": ", ".join(returned["serial_numbers"]) or None, "serial_numbers": returned["serial_numbers"],
        "linked_receipt_id": receipt_id, "linked_return_id": returned["return_id"],
        "done_by_user_id": user_id, "transaction_datetime": created, "remarks": reason,
        "customer_details": receipt["supplier"], "condition": data.condition,
    }, session=session)
    return returned


@router.post("/{receipt_id}/returns", status_code=201)
async def create_supplier_return(receipt_id: str, data: SupplierReturn, user=Depends(require_admin)):
    if get_db_mode() != "mongo":
        raise HTTPException(503, "Supplier returns require transactional MongoDB")
    db = get_db()
    try:
        async with await db.client.start_session() as session:
            return await session.with_transaction(
                lambda active: return_to_supplier(db, active, receipt_id, data, user["user_id"])
            )
    except OperationFailure as exc:
        if exc.code == 20:
            raise HTTPException(503, "Supplier returns require a MongoDB replica set or sharded cluster") from exc
        raise
