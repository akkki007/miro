def line_total(unit_price, quantity):
    return unit_price * quantity


def apply_discount(total, percent):
    return round(total * (1 - percent / 100))
