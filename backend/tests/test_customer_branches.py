import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.models.job import JobCreate
from app.routers import jobs
from app.utils.amc import same_amc_site


def test_amc_branch_id_takes_precedence_over_address():
    assert same_amc_site({"branch_id": "B2", "location": "Old address"}, {"branch_id": "B2", "location": "New address"})
    assert not same_amc_site({"branch_id": "B2", "location": "Shared address"}, {"branch_id": "B3", "location": "Shared address"})
    assert same_amc_site({"location": "Kannur"}, {"branch_id": "B2", "location": "Kannur"})


@pytest.mark.parametrize("branch_id", [None, "foreign", "B2"])
def test_job_uses_shared_contact_and_selected_branch(monkeypatch, branch_id):
    customer = {"customer_id": "C1", "customer_key": "key", "customer_name": "ABC", "phone_number": "9000000000",
                "location": "Head Office", "branches": [{"branch_id": "B2", "name": "Warehouse", "location": "Kannur", "map_location": "11,75"}]}
    db = SimpleNamespace(customers=SimpleNamespace(find_one=AsyncMock(return_value=customer), update_one=AsyncMock()),
                         jobs=SimpleNamespace(insert_one=AsyncMock()))
    monkeypatch.setattr(jobs, "get_db", lambda: db)
    monkeypatch.setattr(jobs, "get_sequence_for_today", AsyncMock(return_value=1))
    monkeypatch.setattr(jobs, "notify_roles", AsyncMock())
    monkeypatch.setattr(jobs, "annotate_amc", AsyncMock())
    data = JobCreate(customer_id="C1", branch_id=branch_id, customer_name="Old Name",
                     phone_number="old number", location="Wrong address", work_type="maintenance")
    if branch_id != "B2":
        with pytest.raises(HTTPException) as error:
            asyncio.run(jobs.create_job(data, {}))
        assert error.value.status_code == 400
        db.jobs.insert_one.assert_not_awaited()
    else:
        result = asyncio.run(jobs.create_job(data, {}))
        assert (result["branch_name"], result["location"], result["map_location"]) == ("Warehouse", "Kannur", "11,75")
        assert (result["customer_name"], result["phone_number"]) == ("ABC", "9000000000")
        assert "location" not in db.customers.update_one.call_args.args[1]["$set"]
