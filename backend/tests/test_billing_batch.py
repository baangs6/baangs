import asyncio
from types import SimpleNamespace

from app.routers import billing


def test_billing_list_batches_usage_and_legacy_prices(monkeypatch):
    class Rows:
        calls = 0

        def __init__(self, rows):
            self.rows = rows

        def find(self, query):
            self.calls += 1
            return self

        def sort(self, *args):
            return self

        async def to_list(self, limit):
            return self.rows

        async def __aiter__(self):
            for row in self.rows:
                yield row

    db = SimpleNamespace(
        billing=Rows([dict(billing_id=job, job_id=job, complete_date="2026-12-06",
                           invoice_amount=100, expense=0, material_amount=0, service_amount=100)
                      for job in ("A", "B")]),
        job_inventory_usage=Rows([
            dict(job_id="A", barcode="P", quantity_used=2, unit_selling_price=10),
            dict(job_id="B", barcode="P", quantity_used=1),
        ]),
        inventory=Rows([dict(barcode="P", selling_price=30)]),
    )
    monkeypatch.setattr(billing, "get_db", lambda: db)
    rows = asyncio.run(billing.list_billing(month=None, date_from=None, date_to=None, technician_name=None, job_id=None))
    assert [row["invoice_amount"] for row in rows] == [120, 130]
    assert db.job_inventory_usage.calls == db.inventory.calls == 1
