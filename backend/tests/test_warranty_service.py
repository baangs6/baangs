import pytest
from fastapi import HTTPException

from app.routers.warranty_service import CaseUpdate, validate_update


@pytest.mark.parametrize("status,target,fields", [
    ("awaiting_dispatch", "received", {"outcome": "repaired"}),
    ("under_service", "received", {}),
    ("under_service", "received", {"outcome": "replaced", "replacement_serial": "old"}),
    ("received", "closed", {"outcome": "repaired"}),
])
def test_invalid_transitions_and_handover_are_rejected(status, target, fields):
    with pytest.raises(HTTPException):
        validate_update({"status": status, "serial": "OLD"}, CaseUpdate(revision=0, status=target, **fields))


def test_replacement_and_handover_are_accepted():
    validate_update({"status": "under_service", "serial": "OLD"},
                    CaseUpdate(revision=0, status="received", outcome="replaced", replacement_serial="NEW"))
    validate_update({"status": "received", "serial": "OLD"},
                    CaseUpdate(revision=1, status="closed", outcome="replaced", replacement_serial="NEW", note="Inspected and handed over"))
