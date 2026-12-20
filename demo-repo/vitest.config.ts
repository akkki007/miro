import { defineConfig } from "vitest/config";

// SHUFFLE_SEED lets the Runner reproduce an exact test order.
const seed = Number(process.env.SHUFFLE_SEED) || Date.now();

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    sequence: { shuffle: { files: true, tests: true }, seed },
  },
});
