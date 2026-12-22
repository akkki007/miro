import random
import threading
import time


class Job:
    """A background job that finishes after 5 to 35 ms."""

    def __init__(self):
        self.done = False
        self._thread = threading.Thread(target=self._work)

    def _work(self):
        time.sleep(random.uniform(0.005, 0.035))
        self.done = True

    def start(self):
        self._thread.start()

    def join(self, timeout=None):
        self._thread.join(timeout)
