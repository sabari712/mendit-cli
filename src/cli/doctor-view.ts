// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { DoctorCheck } from "../doctor/doctor.js";
import type { Theme } from "./theme.js";

export function printDoctor(t: Theme, line: (s?: string) => void, checks: DoctorCheck[]): void {
  let group = "";
  line(t.accentBold("Mendit Doctor"));
  for (const c of checks) {
    if (c.group !== group) {
      group = c.group;
      line();
      line(t.bold(group));
    }
    const sym = c.status === "ok" ? t.green(t.sym.ok) : c.status === "warn" ? t.yellow(t.sym.warn) : c.status === "fail" ? t.red(t.sym.fail) : t.cyan(t.sym.info);
    line(`  ${sym} ${c.label.padEnd(16)} ${c.detail}`);
    if (c.hint) line(`    ${t.dim(t.sym.arrow)} ${t.dim(c.hint)}`);
  }
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  line();
  line(fails ? t.red(`${fails} problem(s) need attention.`) : warns ? t.yellow(`Ready, with ${warns} warning(s).`) : t.green("Everything looks good."));
}
