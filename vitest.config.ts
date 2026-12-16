import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // One worker keeps memory low (8 GB shared machine) and the dev store deterministic.
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    env: { IMMORTAL_DEV_STORE: "", NODE_ENV: "test" },
  },
});
