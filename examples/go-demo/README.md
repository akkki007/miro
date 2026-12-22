# Go demo

A small Go module with planted flaky tests, for Night Shift to find and fix.

```sh
node src/cli.ts start --repo examples/go-demo --reruns 30
```

| Test | Why it is flaky |
| --- | --- |
| `settings/settings_test.go::TestDefaultThemeIsLight` | Order: another test leaves the theme set to dark. |
| `pricing/pricing_test.go::TestDiscountedTotalIsPositive` | Randomness: a quantity of 0 gives a total of 0. |
| `jobs/jobs_test.go::TestBackgroundJobCompletes` | Timing: the test waits 20 ms for a job that takes 5 to 35 ms. |
