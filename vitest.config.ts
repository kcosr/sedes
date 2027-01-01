import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const rootDirectory = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // Resolve every Electron import to the same mocked module, even with the desktop dependencies installed.
      electron: path.resolve(rootDirectory, "tests/support/electron-native-stub.mjs"),
      "@client": path.resolve(rootDirectory, "src/client"),
      "@shared": path.resolve(rootDirectory, "src/shared"),
    },
  },
  test: {
    environment: "node",
    // Half the logical processors, from four workers up to sixteen, keeps a
    // shared host responsive.
    maxWorkers: Math.min(16, Math.max(4, Math.floor(os.availableParallelism() / 2))),
    include: ["src/**/*.test.{ts,tsx}", "tests/**/*.test.{ts,tsx,mjs}"],
    exclude: [
      "tests/e2e/**",
      "tests/real-pi/**",
      "tests/real-pi-cli/**",
      "tests/real-pi-native/**",
      "tests/live-pi-native/**",
      "tests/live-antigravity/**",
      "tests/real-codex-agent-tools/**",
      "tests/real-claude/**",
      "tests/real-grok/**",
      "tests/real-opencode/**",
      "tests/live-opencode/**",
      "tests/native-voice/**",
      "**/node_modules/**",
      "dist/**",
    ],
    globalSetup: ["tests/support/vitest-global-setup.ts"],
    setupFiles: ["tests/setup.ts"],
    coverage: {
      reporter: ["text", "html"],
    },
  },
});
