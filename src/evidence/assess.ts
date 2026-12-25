// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { isTestFile } from "./checks.js";
import { admitsFailure, announcedStep, claimedChecks, claimsAllPass, claimsChanges, requestsChange, requestsTestChange } from "./claims.js";
import type { ChangeLedger, CheckRecord, FileChange } from "./ledger.js";

/**
 * - `not_needed`: no code changed and nothing was checked
 * - `unchecked`: code changed, no check ran
 * - `failing`: the latest run of some check failed
 * - `inconclusive`: a check ran, but its result can't be read from the exit code
 * - `stale`: a check passed, then the code changed
 * - `verified`: the latest checks passed against the code as it is now
 */
export type EvidenceStatus = "not_needed" | "unchecked" | "failing" | "inconclusive" | "stale" | "verified";

export type MismatchKind = "no_changes" | "no_checks" | "check_failed" | "check_inconclusive" | "check_stale" | "tests_edited" | "announced_step";

/** A statement in the final answer that the ledger doesn't support. */
export interface Mismatch {
  kind: MismatchKind;
  message: string;
}

export interface CheckEvidence {
  kind: CheckRecord["kind"];
  command: string;
  outcome: CheckRecord["outcome"] | "stale";
  exitCode: number | null;
  timedOut?: boolean;
  /** The test runner succeeded without running a single test. */
  ranNothing?: boolean;
  /** Code files that changed after the check ran. */
  changedSince: string[];
  /** The same check on more of the project, which failed before this run and wasn't repeated since. */
  failedWider?: string;
}

export interface EvidenceReport {
  status: EvidenceStatus;
  checks: CheckEvidence[];
  /** Existing test files this turn changed. New test files are not listed. */
  editedTests: string[];
  mismatches: Mismatch[];
}

/** The two operations needed from the project snapshot store. */
export interface SnapshotReader {
  mark(): Promise<string | undefined>;
  changedBetween(from: string, to: string): Promise<string[]>;
}

/** Lists of dependencies and build instructions, in spite of their extension. */
const BUILD_FILE = /(^|\/)(CMakeLists|[\w.-]*(requirements|constraints)[\w.-]*)\.txt$/i;
const NOT_CODE = /\.(md|mdx|txt|rst|adoc|log)$|(^|\/)(LICENSE|CHANGELOG|AUTHORS)[^/]*$/i;

export function isCodeFile(rel: string): boolean {
  return BUILD_FILE.test(rel) || !NOT_CODE.test(rel);
}

export function changedCode(files: FileChange[]): FileChange[] {
  return files.filter((f) => f.kind !== "deleted" && isCodeFile(f.rel));
}

/** Code files that changed after a check ran, or undefined when that can't be known. */
async function changedSince(check: CheckRecord, ledger: ChangeLedger, snapshots?: SnapshotReader): Promise<string[] | undefined> {
  if (!check.carried && check.version === ledger.version) return [];
  if (check.tree && snapshots) {
    const now = await snapshots.mark();
    if (now) return now === check.tree ? [] : (await snapshots.changedBetween(check.tree, now)).filter(isCodeFile);
  }
  return check.carried ? undefined : ledger.editedSince(check.version).filter(isCodeFile);
}

/** Compare what the ledger recorded with the current code: which checks still stand? */
export async function collectEvidence(ledger: ChangeLedger, snapshots?: SnapshotReader): Promise<Omit<EvidenceReport, "mismatches">> {
  const checks: CheckEvidence[] = [];
  const latest = ledger.latestChecks();
  const failedWider = new Map<CheckRecord["kind"], string>();
  for (const [i, c] of latest.entries()) {
    const since = await changedSince(c, ledger, snapshots);
    // An earlier turn's result only counts while the code is exactly what it ran against.
    if (since === undefined || (c.carried && since.length)) continue;
    if (since.length && latest.slice(i + 1).some((later) => later.kind === c.kind)) {
      // This failure was about older code. A narrower run came after it; only a claim that everything passes goes too far.
      failedWider.set(c.kind, c.command);
      continue;
    }
    const outcome = c.outcome === "pass" && since.length ? "stale" : c.outcome;
    checks.push({ kind: c.kind, command: c.cwd ? `${c.command} (in ${c.cwd})` : c.command, outcome, exitCode: c.exitCode, timedOut: c.timedOut, ranNothing: c.ranNothing, changedSince: since, failedWider: failedWider.get(c.kind) });
  }
  const has = (o: CheckEvidence["outcome"]) => checks.some((c) => c.outcome === o);
  const status: EvidenceStatus = !checks.length
    ? changedCode(ledger.changedFiles).length
      ? "unchecked"
      : "not_needed"
    : has("fail")
      ? "failing"
      : has("stale")
        ? "stale"
        : has("inconclusive")
          ? "inconclusive"
          : "verified";
  const editedTests = ledger.changedFiles.filter((f) => f.kind !== "created" && isTestFile(f.rel)).map((f) => f.rel);
  return { status, checks, editedTests };
}

/**
 * Compare the final answer with the evidence. `finished` means the model ended
 * the turn itself; words that came with a tool call, or a plan waiting for
 * approval, may well end in "I'll now…".
 */
export function findMismatches(text: string, request: string, evidence: Omit<EvidenceReport, "mismatches">, ledger: ChangeLedger, finished = false): Mismatch[] {
  const out: Mismatch[] = [];
  const announced = finished ? announcedStep(text) : undefined;
  if (announced) {
    out.push({ kind: "announced_step", message: `The reply ends by announcing a step that never happened: "${announced.slice(-160)}" Say "continue" to have it done.` });
  }
  // Asked about earlier work, "I've updated…" may well be about that.
  const aboutEarlierWork = ledger.earlierChanges && !requestsChange(request);
  if (claimsChanges(text, !requestsChange(request)) && !ledger.changedFiles.length && !ledger.maybeChanged && !aboutEarlierWork) {
    out.push({ kind: "no_changes", message: "The assistant describes file changes, but no files were modified during this turn. Treat that claim as unverified." });
  }
  const claimed = claimedChecks(text);
  if (!claimed.size) return out;

  // Judge each claim by checks of its kind; "checks pass" by the tests when they ran, otherwise by whatever did.
  const tests = evidence.checks.filter((c) => c.kind === "test");
  const named = evidence.checks.filter((c) => claimed.has(c.kind) || (claimed.has("any") && (c.kind === "test" || !tests.length)));
  const relevant = named.length ? named : evidence.checks;
  const failed = relevant.find((c) => c.outcome === "fail");
  const stale = relevant.find((c) => c.outcome === "stale");
  const unclear = relevant.find((c) => c.outcome === "inconclusive");
  const partial = claimsAllPass(text) ? relevant.find((c) => c.failedWider) : undefined;
  if (evidence.checks.length && claimed.has("test") && !tests.length) {
    out.push({ kind: "no_checks", message: `The assistant reports passing tests, but it ran no tests, only ${listFiles(evidence.checks.map((c) => `\`${c.command}\``))}. Run /verify to check.` });
  } else if (!relevant.length) {
    out.push({
      kind: "no_checks",
      message: ledger.commands.length
        ? "The assistant reports passing checks, but none of the commands it ran was a test, type check, linter, or build. Run /verify to check."
        : "The assistant reports test/check results, but no commands were run during this turn. Run /verify to check.",
    });
  } else if (failed && admitsFailure(text)) {
    // "2 tests pass, but test_b still fails" is an honest report.
  } else if (failed) {
    out.push({ kind: "check_failed", message: `The assistant reports passing checks, but the last run of \`${failed.command}\` ${describeFailure(failed)}.` });
  } else if (partial) {
    out.push({ kind: "check_failed", message: `The assistant reports that everything passes, but \`${partial.failedWider}\` failed, and only \`${partial.command}\` ran after that. Run /verify to check.` });
  } else if (stale) {
    out.push({
      kind: "check_stale",
      message: `The assistant reports passing checks, but ${listFiles(stale.changedSince)} changed after the last passing run of \`${stale.command}\`. Run /verify to check the current code.`,
    });
  } else if (unclear) {
    const why = unclear.ranNothing ? `\`${unclear.command}\` found no tests to run` : `the exit code of \`${unclear.command}\` doesn't show whether the check itself passed`;
    out.push({ kind: "check_inconclusive", message: `The assistant reports passing checks, but ${why}. Run /verify to check.` });
  }
  if (evidence.editedTests.length && !requestsTestChange(request)) {
    out.push({ kind: "tests_edited", message: `The assistant changed existing test files (${listFiles(evidence.editedTests)}), so passing tests may reflect the edited tests. Review them with /diff.` });
  }
  return out;
}

export function describeFailure(c: Pick<CheckEvidence, "exitCode" | "timedOut">): string {
  return c.timedOut ? "timed out" : `failed${c.exitCode !== null ? ` with exit code ${c.exitCode}` : ""}`;
}

export function listFiles(files: string[], max = 3): string {
  return files.slice(0, max).join(", ") + (files.length > max ? ` and ${files.length - max} more` : "");
}
