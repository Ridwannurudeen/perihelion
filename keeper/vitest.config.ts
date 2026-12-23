import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**", "test/integration/**"],
    // Spawning the compiled CLI on a shared WSL /mnt/c checkout can take
    // several seconds when the host is busy.
    testTimeout: 30_000,
  },
});
