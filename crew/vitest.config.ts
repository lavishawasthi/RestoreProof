import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 15000,
    coverage: {
      include: ["src/**/*.ts"],
      reporter: [["lcovonly", { projectRoot: fileURLToPath(new URL("..", import.meta.url)) }]]
    }
  }
});
