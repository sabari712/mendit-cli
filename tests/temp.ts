// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Everything a test run creates goes into one folder, which is removed when the run ends. */
export const TEMP = (process.env.MENDIT_TEST_TEMP ??= join(tmpdir(), `mendit-tests-${process.pid}`));
export const tempEnv = { MENDIT_TEST_TEMP: TEMP, TMPDIR: TEMP, TEMP, TMP: TEMP };

export default function setup(): () => void {
  mkdirSync(TEMP, { recursive: true });
  return () => {
    try {
      rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* a program that is still closing holds a file; the system cleans up its temp folder */
    }
  };
}
