from io import BytesIO

import pytest
from reportlab.pdfgen import canvas

from app.utils.supplier_invoice import invoice_text, parse_invoice


def test_extracts_digital_invoice_without_inventing_serials_or_using_total():
    buffer = BytesIO()
    pdf = canvas.Canvas(buffer)
    pdf.setFont("Courier", 10)
    for y, text in [
        (780, "Supplier: Test Supplier"),
        (760, "Invoice No: INV-100"),
        (740, "Invoice Date: 07/12/2026"),
        (720, "Description       Qty       Rate       Amount"),
        (700, "Camera            2         1,200.50   2,401.00"),
        (680, "Total             2         1,200.50   2,401.00"),
    ]:
        pdf.drawString(30, y, text)
    pdf.save()
    result = parse_invoice(invoice_text(buffer.getvalue()))
    assert (result["supplier"], result["invoice_number"], result["invoice_date"]) == ("Test Supplier", "INV-100", "2026-12-07")
    assert result["lines"] == [{"description": "Camera", "quantity": "2", "unit_cost": "1200.50", "serials": [], "tax": "", "discount": ""}]


def test_rejects_pdf_without_text():
    buffer = BytesIO()
    pdf = canvas.Canvas(buffer)
    pdf.rect(20, 20, 30, 30)
    pdf.save()
    with pytest.raises(ValueError, match="No readable text"):
        invoice_text(buffer.getvalue())
