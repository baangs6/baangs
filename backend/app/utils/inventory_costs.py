from decimal import Decimal, ROUND_HALF_UP


def weighted_cost(existing_qty, existing_cost, added_qty, added_cost):
    if added_cost is None or (existing_qty > 0 and existing_cost is None):
        return None
    old, added = Decimal(str(existing_qty)), Decimal(str(added_qty))
    total = old * Decimal(str(existing_cost or 0)) + added * Decimal(str(added_cost))
    return float((total / (old + added)).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP))


def unit_stock_cost(stock, serial=None):
    if serial:
        for row in stock.get("receipt_serial_costs", []):
            if row["serial"].casefold() == serial.strip().casefold():
                return row["unit_cost"]
        if "receipt_serial_costs" in stock:
            return None
    if "receipt_weighted_cost" in stock:
        return stock["receipt_weighted_cost"]
    return stock.get("purchase_price") or None
