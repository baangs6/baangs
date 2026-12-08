from fastapi import HTTPException


def invoice_locked(bill):
    return bool(bill and (bill.get("report_sent_at") or (bill.get("collected_amount") or 0) > 0))


def require_editable_invoice(bill):
    if invoice_locked(bill):
        raise HTTPException(409, "This invoice is sent or has a payment. Its charges and job items cannot be edited.")
