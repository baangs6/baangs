import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.routers import job_costs


def collection(rows):
    return SimpleNamespace(find=lambda *_: SimpleNamespace(to_list=AsyncMock(return_value=rows)))


def test_labour_uses_contract_pay_and_leaves_missing_rates_unknown():
    assert job_costs.labour_cost({"monthly_salary": 24000}, 2) == 250
    assert job_costs.labour_cost({"salary_type": "daily", "daily_wage": 1100}, 3) == 412.50
    assert job_costs.labour_cost({}, 3) is None
    assert job_costs.labour_cost({}, 0) == 0


@pytest.mark.parametrize("unit_cost, expected_profit", [(1000, 1847.50), (None, None)])
def test_job_profit_uses_purchase_cost_not_payment_or_selling_price(monkeypatch, unit_cost, expected_profit):
    db = SimpleNamespace(
        jobs=SimpleNamespace(find_one=AsyncMock(return_value={"assigned_staff_id": "T1", "additional_staff_ids": ["T2"]})),
        job_labour=collection([{"staff_id": "T1", "cost": 250, "travel_km": 18, "mileage_rate": 5}, {"staff_id": "T2", "cost": 412.50, "travel_km": 0}]),
        staff=collection([]),
        job_inventory_usage=collection([{"item_name": "Camera", "quantity_used": 2, "unit_purchase_cost": unit_cost, "unit_selling_price": 1500}]),
        daily_updates=collection([{"expense": 400}]),
        billing=SimpleNamespace(find_one=AsyncMock(return_value={"invoice_amount": 5000, "expense": 400, "collected_amount": 1000})),
    )
    monkeypatch.setattr(job_costs, "get_db", lambda: db)
    monkeypatch.setattr(job_costs, "reconcile_materials", AsyncMock(return_value={"invoice_amount": 5000, "expense": 400}))
    result = asyncio.run(job_costs.profitability("J1", {}))
    assert result["profit"] == expected_profit
    assert result["incomplete"] is (unit_cost is None)
    assert result["expenses"] == 400
    assert result["travel_total"] == 90


def test_food_splits_across_distinct_jobs_and_preserves_unpaid_share():
    updates = [
        {"assigned_staff_id": "T1", "job_id": job_id, "work_event": event, "update_time": f"2026-12-06T{time}:00+05:30"}
        for job_id, event, time in [
            ("J1", "start_work", "09:00"), ("J1", "end_work", "10:15"),
            ("J2", "start_work", "11:00"), ("J3", "start_work", "13:00"),
        ]
    ]
    db = SimpleNamespace(daily_updates=collection(updates), attendance_allowances=collection([
        {"staff_id": "T1", "date": "2026-12-06", "amount": 180, "paid_amount": 120},
    ]))
    events = job_costs.work_events(updates[:2])
    assert job_costs.visit_details(events)["T1"][0]["minutes"] == 75
    assert asyncio.run(job_costs.food_shares(db, events, "J1"))["T1"] == [4000, 2000]
    assert sum(job_costs.allocated_paise(100, ["J1", "J2", "J3"], key) for key in ["J1", "J2", "J3"]) == 10000


def test_technician_cannot_override_cost_or_record_other_staff():
    user = {"role": "technician", "staff_id": "T1"}
    for staff_id, entry in [("T2", job_costs.LabourEntry(hours=2)), ("T1", job_costs.LabourEntry(hours=2, fixed_cost=1))]:
        with pytest.raises(HTTPException) as error:
            asyncio.run(job_costs.save_labour("J1", staff_id, entry, user))
        assert error.value.status_code == 403
