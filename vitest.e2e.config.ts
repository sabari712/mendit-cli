// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { defineConfig } from "vitest/config";
import { tempEnv } from "./tests/temp.js";

// End-to-end tests run the built CLI (npm run build first).
export default defineConfig({
  test: {
    include: ["e2e/**/*.e2e.ts"],
    globalSetup: ["tests/temp.ts"],
    env: tempEnv,
    testTimeout: 90_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
