# Jest demo

A small JavaScript repo with planted flaky tests, for Night Shift to find and fix.

```sh
cd examples/jest-demo && npm install && cd ../..
node src/cli.ts start --repo examples/jest-demo --reruns 30
```

| Test | Why it is flaky |
| --- | --- |
| `test/settings.test.js::default theme is light` | Order: another test leaves the theme set to dark (Jest's `--randomize` shuffles it). |
| `test/pricing.test.js::discounted total is positive` | Randomness: a quantity of 0 gives a total of 0. |
| `test/jobs.test.js::background job completes` | Timing: the test waits 20 ms for a job that takes 5 to 35 ms. |
