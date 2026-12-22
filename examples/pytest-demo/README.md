# pytest demo

A small Python repo with planted flaky tests, for Night Shift to find and fix.

```sh
python -m pip install pytest
node src/cli.ts start --repo examples/pytest-demo --reruns 30
```

| Test | Why it is flaky |
| --- | --- |
| `tests/test_settings.py::test_default_theme_is_light` | Order: another test leaves the theme set to dark. |
| `tests/test_pricing.py::test_discounted_total_is_positive` | Randomness: a quantity of 0 gives a total of 0. |
| `tests/test_jobs.py::test_background_job_completes` | Timing: the test waits 20 ms for a job that takes 5 to 35 ms. |
