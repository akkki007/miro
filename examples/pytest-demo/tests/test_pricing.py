import random

from shop.pricing import apply_discount, line_total


def test_discounted_total_is_positive():
    quantity = random.randint(0, 9)
    assert apply_discount(line_total(640, quantity), 5) > 0


def test_line_total_multiplies():
    assert line_total(250, 4) == 1000


def test_discount_rounds():
    assert apply_discount(999, 10) == 899
