import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

from app.routers import billing


def test_record_payment_adds_to_balance_without_rewriting_invoice(monkeypatch):
    bill = {
        "billing_id": "B1", "job_id": "J1", "complete_date": "2026-12-05",
        "invoice_amount": 2000, "collected_amount": 1000, "expense": 0,
        "material_amount": 500, "report_sent_at": "2026-12-05",
    }
    async def save(query, update, **kwargs):
        assert query["collected_amount"] == 1000
        assert "invoice_amount" not in update["$set"]
        assert update["$set"]["report_history"][-1]["payment_received_date"] == "2026-12-04"
        return {**bill, **update["$set"]}

    collection = SimpleNamespace(find_one=AsyncMock(return_value=bill), find_one_and_update=save)
    monkeypatch.setattr(billing, "get_db", lambda: SimpleNamespace(billing=collection))
    monkeypatch.setattr(billing, "today_ist_str", lambda: "2026-12-06")
    result = asyncio.run(billing.record_payment("B1", billing.PaymentEntry(amount=500, payment_mode="upi", payment_received_date="2026-12-04"), {}))
    assert result["payment_received_date"] == "2026-12-04"
    assert result["collected_amount"] == 1500
    assert result["invoice_amount"] == 2000
    assert result["report_sent_at"] == bill["report_sent_at"]
