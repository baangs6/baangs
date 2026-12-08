import asyncio
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.routers import inventory, inventory_controls, inventory_receipts, job_items, jobs
from app.models.inventory import InventoryAdjustmentRequest, InventoryItemCreate
from app.utils import inventory_writes
from app.mock_database import _matches, _apply_update
from app.utils.inventory_serials import ensure_serial_unissued


STOCK = {"_id": "stock-1", "barcode": "CAM", "item_name": "Camera", "model_number": "M1",
         "current_quantity": 8, "selling_price": 100, "purchase_price": 70, "status": "active"}
USED = {"_id": "usage-1", "job_id": "JOB", "job_update_id": "UP", "inventory_item_id": "stock-1",
        "barcode": "CAM", "item_name": "Camera", "model_number": "M1", "quantity_used": 2,
        "unit_selling_price": 100, "serial_number": None, "warranty_years": 1}
BILL = {"_id": "bill-1", "job_id": "JOB", "billing_id": "BILL", "material_amount": 200,
        "service_amount": 50, "invoice_amount": 250, "collected_amount": 0, "expense": 10}


class Collection:
    def __init__(self, db, name):
        self.db, self.name = db, name

    def find(self, query, session=None):
        assert session is None or session is self.db.session
        rows = deepcopy([row for row in self.db.data[self.name] if _matches(row, query)])
        async def to_list(_):
            return rows
        return SimpleNamespace(to_list=to_list)

    async def find_one(self, query, session=None):
        rows = await self.find(query, session).to_list(None)
        return rows[0] if rows else None

    async def update_one(self, query, update, session=None):
        assert session is self.db.session
        for i, row in enumerate(self.db.data[self.name]):
            if _matches(row, query):
                self.db.data[self.name][i] = _apply_update(row, update, query)
                return

    async def find_one_and_update(self, query, update, return_document=True, session=None):
        old = await self.find_one(query, session)
        if old is None:
            return None
        await self.update_one(query, update, session)
        return await self.find_one({"_id": old["_id"]}, session)

    async def insert_one(self, row, session=None):
        assert session is self.db.session
        if self.name == "inventory_transactions" and self.db.fail_log:
            raise RuntimeError("simulated movement log failure")
        self.db.data[self.name].append(deepcopy(row))

    async def delete_one(self, query, session=None):
        assert session is self.db.session
        length = len(self.db.data[self.name])
        self.db.data[self.name] = [row for row in self.db.data[self.name] if not _matches(row, query)]
        return SimpleNamespace(deleted_count=length - len(self.db.data[self.name]))

    async def replace_one(self, query, row, upsert=False, session=None):
        if self.name == "billing" and self.db.fail_billing:
            raise RuntimeError("simulated billing write failure")
        await self.delete_one(query, session)
        await self.insert_one(row, session)


class Session:
    def __init__(self, db):
        self.db = db

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass

    async def with_transaction(self, callback):
        snapshot = deepcopy(self.db.data)
        try:
            return await callback(self)
        except Exception:
            self.db.data = snapshot
            raise


class Database:
    def __init__(self):
        self.data = {"jobs": [{"_id": "job-1", "job_id": "JOB", "status": "complete"}],
            "inventory": [deepcopy(STOCK)], "job_inventory_usage": [deepcopy(USED)],
            "billing": [deepcopy(BILL)], "inventory_transactions": [], "warranty_service": [],
            "daily_updates": [{"_id": "update-1", "update_id": "UP", "job_id": "JOB", "inventory_used": [deepcopy(USED)]}]}
        self.session = Session(self)
        self.client = self
        self.fail_billing = False
        self.fail_log = False

    async def start_session(self):
        return self.session

    def __getattr__(self, name):
        return Collection(self, name)


def payload(db, quantity=3, price=150, items=None):
    return job_items.JobItemsEdit(version=job_items.items_version(db.data["job_inventory_usage"]), return_reason="Returned to stock",
        items=items if items is not None else [{"usage_id": "usage-1", "barcode": "CAM",
            "quantity_used": quantity, "unit_selling_price": price, "warranty_years": 3}])


def save(monkeypatch, db, body):
    monkeypatch.setattr(job_items, "get_db", lambda: db)
    monkeypatch.setattr(job_items, "get_db_mode", lambda: "mongo")
    return asyncio.run(job_items.edit_items("JOB", body, {"user_id": "ADMIN"}))


def test_draft_edit_updates_stock_prices_and_warranty_snapshots(monkeypatch):
    db = Database()
    save(monkeypatch, db, payload(db))
    assert db.data["inventory"][0]["current_quantity"] == 7
    assert db.data["inventory"][0]["selling_price"] == 100
    assert db.data["inventory"][0]["purchase_price"] == 70
    assert db.data["billing"][0]["invoice_amount"] == 500
    assert db.data["billing"][0]["collected_amount"] == 0
    assert db.data["daily_updates"][0]["inventory_used"][0]["warranty_years"] == 3
    assert db.data["inventory_transactions"][0]["quantity_changed"] == -1


@pytest.mark.parametrize("change", [{"collected_amount": 120}, {"report_sent_at": "2026-12-07"}])
def test_sent_or_paid_invoice_blocks_stock_edit(monkeypatch, change):
    db = Database()
    db.data["billing"][0].update(change)
    before = deepcopy(db.data)
    with pytest.raises(HTTPException) as error:
        save(monkeypatch, db, payload(db, items=[]))
    assert error.value.status_code == 409
    assert db.data == before


def test_remove_last_item_returns_stock_and_clears_material(monkeypatch):
    db = Database()
    save(monkeypatch, db, payload(db, items=[]))
    assert db.data["inventory"][0]["current_quantity"] == 10
    assert not db.data["job_inventory_usage"]
    assert not db.data["daily_updates"][0]["inventory_used"]
    assert db.data["billing"][0]["material_amount"] == 0
    assert db.data["billing"][0]["invoice_amount"] == 50


@pytest.mark.parametrize("failure", ["stock", "billing", "stale"])
def test_failed_save_keeps_all_records_unchanged(monkeypatch, failure):
    db = Database()
    body = payload(db, quantity=99 if failure == "stock" else 3)
    if failure == "billing":
        db.fail_billing = True
    if failure == "stale":
        body.version = "0" * 64
    original = deepcopy(db.data)
    with pytest.raises((HTTPException, RuntimeError)):
        save(monkeypatch, db, body)
    assert db.data == original


def test_amc_discount_and_waiver_are_preserved(monkeypatch):
    db = Database()
    db.data["jobs"][0]["amc_benefits"] = {"free_service": True, "product_discount_percent": 10}
    db.data["billing"][0].update(service_gross_amount=50, service_amount=0)
    save(monkeypatch, db, payload(db))
    assert db.data["billing"][0]["invoice_amount"] == 405
    assert db.data["billing"][0]["amc_service_waiver"] == 50


def test_add_catalogue_item_and_decrease_quantity(monkeypatch):
    db = Database()
    save(monkeypatch, db, payload(db, quantity=1))
    assert db.data["inventory"][0]["current_quantity"] == 9
    body = payload(db, items=[{"barcode": "CAM", "quantity_used": 2, "unit_selling_price": 200}])
    save(monkeypatch, db, body)
    assert db.data["inventory"][0]["current_quantity"] == 8
    assert db.data["job_inventory_usage"][0]["_id"] != "usage-1"


@pytest.mark.parametrize("field,value", [("quantity_used", 0), ("quantity_used", -1),
    ("unit_selling_price", -1), ("unit_selling_price", float("nan")), ("warranty_years", 6)])
def test_invalid_input(field, value):
    with pytest.raises(ValidationError):
        job_items.JobItem(**({"barcode": "CAM", "quantity_used": 1, "unit_selling_price": 1} | {field: value}))


def test_duplicate_serial_is_rejected():
    item = job_items.JobItem(barcode="CAM", quantity_used=1, unit_selling_price=10, serial_number="SN1")
    with pytest.raises(HTTPException):
        job_items.plan_items([], [item, item], {"CAM": {**STOCK, "serial_numbers": ["SN1"]}}, "JOB", "ADMIN")


def test_unknown_stock_serial_is_rejected():
    item = job_items.JobItem(barcode="CAM", quantity_used=1, unit_selling_price=10, serial_number="OTHER")
    with pytest.raises(HTTPException, match="serial number recorded in stock"):
        job_items.plan_items([], [item], {"CAM": {**STOCK, "serial_numbers": ["SN1"]}}, "JOB", "ADMIN")


def test_serial_already_issued_to_another_job_is_rejected():
    session = object()
    locked = AsyncMock()
    lookup = AsyncMock(return_value={"job_id": "OTHER"})
    db = SimpleNamespace(inventory_serial_locks=SimpleNamespace(update_one=locked),
                         job_inventory_usage=SimpleNamespace(find_one=lookup))
    with pytest.raises(HTTPException) as error:
        asyncio.run(ensure_serial_unissued(db, session, "M1", "CAM", "SN1", exclude_job="JOB"))
    assert error.value.status_code == 409
    assert locked.call_args.args[0] == {"_id": {"model": "m1", "serial": "sn1"}}
    assert lookup.call_args.args[0]["job_id"] == {"$ne": "JOB"}
    assert lookup.call_args.kwargs["session"] is session


def test_adjustment_rolls_back_if_log_write_fails(monkeypatch):
    db = Database()
    db.fail_log = True
    monkeypatch.setattr(inventory, "get_db", lambda: db)
    monkeypatch.setattr(inventory, "get_db_mode", lambda: "mongo")
    with pytest.raises(RuntimeError, match="movement log failure"):
        asyncio.run(inventory.adjust_stock("CAM", InventoryAdjustmentRequest(quantity_changed=-1), {"user_id": "ADMIN"}))
    assert db.data["inventory"][0]["current_quantity"] == STOCK["current_quantity"]
    assert db.data["inventory_transactions"] == []


def test_opening_stock_rolls_back_when_movement_cannot_save(monkeypatch):
    db = Database()
    db.fail_log = True
    db.inventory_write_locks = SimpleNamespace(update_one=AsyncMock())
    monkeypatch.setattr(inventory, "get_db", lambda: db)
    monkeypatch.setattr(inventory_writes, "get_db_mode", lambda: "mongo")
    with pytest.raises(RuntimeError, match="movement log failure"):
        asyncio.run(inventory.create_item(InventoryItemCreate(item_name="New", model_number="NEW", unit_type="Pcs", opening_quantity=4), {"user_id": "ADMIN"}))
    assert db.data["inventory"] == [STOCK]


def test_count_and_quarantine_are_versioned_and_stock_can_be_released(monkeypatch):
    db = Database()
    db.data["inventory"][0]["receipt_weighted_cost"] = 70
    monkeypatch.setattr(inventory_controls, "get_db", lambda: db)
    monkeypatch.setattr(inventory_writes, "get_db_mode", lambda: "mongo")
    user = {"user_id": "ADMIN"}
    before = asyncio.run(inventory_controls.get_stock_control("CAM", user))
    action = inventory_controls.StockAction(version=before["version"], quantity=2, reason="Damaged")
    assert asyncio.run(inventory_controls.quarantine_stock("CAM", action, user))["quantity"] == 6
    with pytest.raises(HTTPException) as stale:
        asyncio.run(inventory_controls.reconcile("CAM", action, user))
    assert stale.value.status_code == 409
    held = asyncio.run(inventory_controls.get_stock_control("CAM", user))
    batch = held["quarantine"][0]["id"]
    release = inventory_controls.ReleaseAction(version=held["version"], reason="Passed inspection")
    assert asyncio.run(inventory_controls.release_stock("CAM", batch, release, user))["quantity"] == 8
    balance = asyncio.run(inventory_controls.get_stock_control("CAM", user))
    count = inventory_controls.StockAction(version=balance["version"], quantity=7, reason="Physical count")
    assert asyncio.run(inventory_controls.reconcile("CAM", count, user))["quantity"] == 7
    assert [row["transaction_type"] for row in db.data["inventory_transactions"]] == [
        "stock_quarantined", "quarantine_released", "stock_reconciled",
    ]


def test_supplier_receipt_is_atomic_and_idempotent_by_supplier_invoice(monkeypatch):
    db = Database()
    db.data["inventory_receipts"] = []
    db.data["inventory"][0]["receipt_weighted_cost"] = 70
    monkeypatch.setattr(inventory_receipts, "get_db", lambda: db)
    monkeypatch.setattr(inventory_receipts, "get_db_mode", lambda: "mongo")
    receipt = inventory_receipts.Receipt(
        supplier="  Example Supplier  ", invoice_number=" INV-1 ", invoice_date="2025-01-01",
        lines=[{"barcode": "CAM", "quantity": 2, "unit_cost": 120}],
    )
    db.fail_log = True
    with pytest.raises(RuntimeError, match="movement log failure"):
        asyncio.run(inventory_receipts.create_receipt(receipt, {"user_id": "ADMIN"}))
    assert db.data["inventory"][0]["current_quantity"] == 8
    assert db.data["inventory_receipts"] == []
    db.fail_log = False
    result = asyncio.run(inventory_receipts.create_receipt(receipt, {"user_id": "ADMIN"}))
    assert db.data["inventory"][0]["current_quantity"] == 10
    assert db.data["inventory"][0]["receipt_weighted_cost"] == 80
    assert db.data["inventory_transactions"][0]["linked_receipt_id"] == result["receipt_id"]
    with pytest.raises(HTTPException) as error:
        asyncio.run(inventory_receipts.create_receipt(receipt.model_copy(update={"invoice_number": "inv-1"}), {"user_id": "ADMIN"}))
    assert error.value.status_code == 409
    assert db.data["inventory"][0]["current_quantity"] == 10


def test_serial_receipt_cost_is_used_instead_of_catalogue_price():
    stock = {**STOCK, "serial_numbers": ["A", "B"],
             "receipt_serial_costs": [{"serial": "B", "unit_cost": 83.50}]}
    items = [job_items.JobItem(barcode="CAM", quantity_used=1, unit_selling_price=100, serial_number=serial) for serial in ["A", "B"]]
    rows, _ = job_items.plan_items([], items, {"CAM": stock}, "JOB", "ADMIN")
    assert [row["unit_purchase_cost"] for row in rows] == [None, 83.50]


def test_supplier_return_removes_stock_once_and_rolls_back_failed_log(monkeypatch):
    db = Database()
    db.data["inventory_receipts"] = [{"_id": "receipt", "receipt_id": "R1", "supplier": "Supplier",
                                       "lines": [{"barcode": "CAM", "quantity": 2, "unit_cost": 70, "serial_numbers": []}]}]
    monkeypatch.setattr(inventory_receipts, "get_db", lambda: db)
    monkeypatch.setattr(inventory_receipts, "get_db_mode", lambda: "mongo")
    data = inventory_receipts.SupplierReturn(request_id="11111111-1111-4111-8111-111111111111",
                                             barcode="CAM", quantity=1, condition="defective", reason="Damaged")
    def send():
        return asyncio.run(inventory_receipts.create_supplier_return("R1", data, {"user_id": "ADMIN"}))
    db.fail_log = True
    with pytest.raises(RuntimeError, match="movement log failure"):
        send()
    assert db.data["inventory"][0]["current_quantity"] == 8
    assert not db.data["inventory_receipts"][0].get("returns")
    db.fail_log = False
    first = send()
    assert send()["return_id"] == first["return_id"]
    assert db.data["inventory"][0]["current_quantity"] == 7
    assert db.data["inventory_transactions"][0]["linked_return_id"] == first["return_id"]
    assert len(db.data["inventory_transactions"]) == 1


def test_cannot_hard_delete_job_with_issued_stock(monkeypatch):
    db = Database()
    monkeypatch.setattr(jobs, "get_db", lambda: db)
    monkeypatch.setattr(jobs, "get_db_mode", lambda: "mongo")
    with pytest.raises(HTTPException) as error:
        asyncio.run(jobs.delete_job("JOB", {}))
    assert error.value.status_code == 409
    assert db.data["jobs"][0]["job_id"] == "JOB"
    assert db.data["job_inventory_usage"] == [USED]


def test_verified_manual_snapshot_tracks_corrections_and_removal(monkeypatch):
    db = Database()
    db.data["daily_updates"][0]["manual_inventory_items"] = [{"inventory_item_id": "stock-1", "verification_status": "verified"}]
    save(monkeypatch, db, payload(db))
    manual = db.data["daily_updates"][0]["manual_inventory_items"][0]
    assert manual["warranty_years"] == 3
    assert manual["selling_price"] == 150
    save(monkeypatch, db, payload(db, items=[]))
    assert db.data["daily_updates"][0]["manual_inventory_items"] == []


def test_item_list_is_not_truncated(monkeypatch):
    from unittest.mock import AsyncMock
    rows = [{**USED, "_id": str(i)} for i in range(150)]
    result = AsyncMock(return_value=rows)
    db = SimpleNamespace(jobs=SimpleNamespace(find_one=AsyncMock(return_value={"job_id": "JOB"})),
        job_inventory_usage=SimpleNamespace(find=lambda *args, **kwargs: SimpleNamespace(to_list=result)))
    monkeypatch.setattr(job_items, "get_db", lambda: db)
    response = asyncio.run(job_items.get_items("JOB", {}))
    assert len(response["items"]) == 150
    result.assert_awaited_once_with(None)


@pytest.mark.parametrize("role", ["technician", "sales"])
def test_api_denies_item_editing_for_other_roles(role):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.auth.utils import get_current_user
    app = FastAPI()
    app.include_router(job_items.router)
    app.dependency_overrides[get_current_user] = lambda: {"role": role, "user_id": "OTHER"}
    client = TestClient(app)
    assert client.get('/jobs/JOB/items').status_code == 403
    assert client.put('/jobs/JOB/items', json={"version": "a" * 64, "items": []}).status_code == 403
