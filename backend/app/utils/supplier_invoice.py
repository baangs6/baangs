import re
from datetime import datetime
from io import BytesIO

from pypdf import PdfReader


def invoice_text(content):
    reader = PdfReader(BytesIO(content))
    if reader.is_encrypted or not 1 <= len(reader.pages) <= 10:
        raise ValueError("Use an unlocked PDF with 1 to 10 pages.")
    text = "\n".join(page.extract_text(extraction_mode="layout") or "" for page in reader.pages)
    if not text.strip():
        raise ValueError("No readable text found. Scanned bills still need manual entry.")
    return text[:60000]


def parse_invoice(text):
    def field(pattern):
        match = re.search(r"^\s*(?:" + pattern + r")\s*[:#]\s*([^\n]+)", text, re.I | re.M)
        return re.split(r"\s{2,}", match[1].strip())[0] if match else None

    raw_date = field(r"invoice date|bill date")
    date = None
    for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y", "%d-%b-%Y"):
        try:
            date = datetime.strptime(raw_date or "", fmt).date().isoformat()
            break
        except ValueError:
            continue

    aliases = {
        "description": {"item", "item name", "description", "product", "product name", "item description"},
        "quantity": {"qty", "qty.", "quantity"},
        "unit_cost": {"rate", "unit price", "unit cost", "price per unit", "rate (rs)", "rate (inr)"},
        "serials": {"serial", "serial no.", "serial numbers", "serial number"},
        "discount": {"discount", "disc", "discount %"},
        "tax": {"gst", "gst %", "tax", "tax %"},
    }
    lines, columns = [], {}
    for row in text.splitlines():
        cells = re.split(r"\s{2,}", row.strip())
        labels = {cell.casefold(): index for index, cell in enumerate(cells)}
        mapped = {key: next((labels[label] for label in names if label in labels), None) for key, names in aliases.items()}
        if all(mapped[key] is not None for key in ("description", "quantity", "unit_cost")):
            columns = mapped
            width = len(cells)
            continue
        if re.match(r"^(?:grand total|sub\s*total|total|amount payable)\b", row.strip(), re.I):
            columns = {}
        if not columns or len(cells) != width:
            continue

        def cell(key):
            index = columns[key]
            return cells[index] if index is not None else ""

        def number(value):
            match = re.fullmatch(r"(?:₹|Rs\.?|INR)?\s*(\d[\d,]*(?:\.\d+)?)", value, re.I)
            return match[1].replace(",", "") if match else ""

        quantity, cost = number(cell("quantity")), number(cell("unit_cost"))
        if quantity and float(quantity) > 0 and cost and cell("description"):
            lines.append({"description": cell("description"), "quantity": quantity, "unit_cost": cost,
                          "serials": [serial.strip() for serial in re.split(r"[,;]", cell("serials")) if serial.strip()],
                          "discount": cell("discount"), "tax": cell("tax")})
        if len(lines) >= 50:
            break

    return {"supplier": field(r"supplier(?: name)?|seller(?: name)?|vendor(?: name)?"),
            "invoice_number": field(r"(?:tax )?invoice (?:no\.?|number)|bill (?:no\.?|number)"),
            "invoice_date": date, "lines": lines, "text": text}
