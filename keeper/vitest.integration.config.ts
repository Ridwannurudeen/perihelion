import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/integration/**/*.test.ts"],
    reporters: ["verbose"],
    disableConsoleIntercept: true,
    testTimeout: 180_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    disableConsoleIntercept: true,
    silent: false,
  },
});
