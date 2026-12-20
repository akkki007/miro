import { defineConfig } from "vitest/config";

// Root suite: only the Night Shift source. The demo repo's tests are flaky on
// purpose and are never part of CI; they are run by the agents instead.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/__fixtures__/**", "src/flake-check.ts"],
      reporter: ["text", "lcov"],
    },
  },
});
