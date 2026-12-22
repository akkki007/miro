# Module-level state shared by every test in the process.
DEFAULTS = {"theme": "light", "currency": "INR"}
_current = dict(DEFAULTS)


def get_settings():
    return _current


def set_theme(theme):
    _current["theme"] = theme


def reset_settings():
    _current.clear()
    _current.update(DEFAULTS)
