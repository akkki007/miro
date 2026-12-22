from shop.settings import get_settings, reset_settings, set_theme


def test_user_can_switch_to_dark_theme():
    set_theme("dark")
    assert get_settings()["theme"] == "dark"


def test_default_theme_is_light():
    assert get_settings()["theme"] == "light"


def test_reset_restores_currency():
    reset_settings()
    assert get_settings()["currency"] == "INR"
