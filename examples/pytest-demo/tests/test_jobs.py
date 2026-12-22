import time

from shop.jobs import Job


def test_background_job_completes():
    job = Job()
    job.start()
    time.sleep(0.02)
    assert job.done
