# JUnit 5 (Maven) demo

A small Java project with planted flaky tests, for Night Shift to find and fix. Needs Java 17+ and Maven.

```sh
node src/cli.ts start --repo examples/maven-demo --reruns 30
```

| Test | Why it is flaky |
| --- | --- |
| `SettingsTest::defaultThemeIsLight` | Order: another test leaves the theme set to dark. |
| `PricingTest::discountedTotalIsPositive` | Randomness: a quantity of 0 gives a total of 0. |
| `JobTest::backgroundJobCompletes` | Timing: the test waits 20 ms for a job that takes 5 to 35 ms. |
