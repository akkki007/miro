import { defineConfig } from "vitest/config";

// Root suite: only the Night Shift source. The demo repo's tests are flaky on
// purpose and are never part of CI; they are run by the agents instead.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // The two CLI entry scripts run as child processes (see crash.test.ts), which v8 coverage cannot see.
      exclude: [
        "src/**/*.test.ts",
        "src/**/__fixtures__/**",
        "src/**/testHelpers.ts",
        "src/flake-check.ts",
        "src/cli.ts",
        // A one-off script that rebuilds the web page's demo data from a local run folder.
        "src/ui/siteData.ts",
      ],
      reporter: ["text", "lcov"],
    },
  },
});
