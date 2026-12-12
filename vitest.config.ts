import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "gpui-kit": fileURLToPath(new URL("./test/fixtures/gpui-kit.ts", import.meta.url)),
      "gpui-base": fileURLToPath(new URL("./test/fixtures/gpui-base.ts", import.meta.url)),
      "herdr": fileURLToPath(new URL("./test/fixtures/herdr-host.ts", import.meta.url)),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 45_000,
    hookTimeout: 45_000,
    fileParallelism: false,
  },
});
