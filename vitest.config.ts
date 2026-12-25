// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { TEMP, tempEnv } from "./tests/temp.js";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/temp.ts"],
    testTimeout: 30_000,
    // Isolate user-level state (config, credentials, sessions) from the developer's machine.
    env: { ...tempEnv, MENDIT_HOME: join(TEMP, "home") },
  },
});
