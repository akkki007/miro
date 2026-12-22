"""Night Shift's pytest plugin: runs the tests in an order fixed by NIGHTSHIFT_SHUFFLE_SEED.

Modules are shuffled, then the tests inside each module, so module-scoped fixtures are still
set up once per module. The same seed always gives the same order, so a failing order can be
replayed. Without the variable the order is left alone.
"""

import os
import random


def pytest_collection_modifyitems(session, config, items):
    seed = os.environ.get("NIGHTSHIFT_SHUFFLE_SEED")
    if not seed:
        return
    rng = random.Random(int(seed))
    modules = {}
    for item in items:
        modules.setdefault(item.nodeid.split("::")[0], []).append(item)
    groups = list(modules.values())
    rng.shuffle(groups)
    for group in groups:
        rng.shuffle(group)
    items[:] = [item for group in groups for item in group]


def pytest_report_header(config):
    seed = os.environ.get("NIGHTSHIFT_SHUFFLE_SEED")
    return f"nightshift shuffle seed: {seed}" if seed else None
