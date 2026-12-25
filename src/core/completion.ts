// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { changedCode, describeFailure, listFiles, type EvidenceReport } from "../evidence/assess.js";
import { admitsFailure, looksUnfinished } from "../evidence/claims.js";
import type { ChangeLedger } from "../evidence/ledger.js";
import { oneLine } from "../util/text.js";
import { NUDGE_AGAIN, NUDGE_CONTINUE, NUDGE_NO_CHANGE } from "./prompts.js";

/** Everything a policy may look at when the model says it is finished. */
export interface CompletionContext {
  /** The model's final message. */
  text: string;
  ledger: ChangeLedger;
  evidence: Pick<EvidenceReport, "status" | "checks">;
  /** The project's test/check command, if known. */
  verifyCommand?: string;
  /** The user asked for a change (not a question or explanation). */
  wantsChange: boolean;
  /** Files the user named, when the model answered without opening anything. */
  unread?: string[];
}

export interface CompletionPolicy {
  /** Also the event name in the session log. */
  id: string;
  group: "progress" | "evidence";
  /** How often it may send the model back in one turn. */
  limit: number;
  /** The message to send back, or undefined to let the turn end. `n` counts from 1. */
  check(ctx: CompletionContext, n: number): string | undefined;
  /** Shown to the user, when they would otherwise see two answers and wonder why. */
  notice?: string;
}

const asksUser = (text: string) => text.trim().endsWith("?");

/**
 * Asked in order whenever the model ends its turn without a tool call. The
 * first policy that objects sends the model back to work with a short note.
 * Each one is bounded, so a model that can't comply still gets to finish and
 * the user sees the evidence instead.
 */
export const COMPLETION_POLICIES: CompletionPolicy[] = [
  {
    // Announced an action, then stopped.
    id: "nudge",
    group: "progress",
    limit: 2,
    check: ({ text }, n) => (looksUnfinished(text) ? (n === 1 ? NUDGE_CONTINUE : NUDGE_AGAIN) : undefined),
  },
  {
    // Answered from a file's name. Small models do this even when told not to.
    id: "unread_nudge",
    group: "progress",
    limit: 1,
    notice: "The model answered without opening the file you named. Asking it to read it first.",
    check: ({ unread, text }) =>
      unread?.length && !asksUser(text)
        ? `[Mendit] You answered without opening ${listFiles(unread)}, so that answer is a guess. Read it now with read_file. Then answer the user's request again, from what the file really contains.`
        : undefined,
  },
  {
    // Code changed, but no test, type check, linter, or build ran.
    id: "verify_nudge",
    group: "evidence",
    limit: 1,
    check: ({ evidence, verifyCommand }) =>
      evidence.status === "unchecked" && verifyCommand
        ? `[Mendit] You changed code but haven't run any checks in this turn. Run the relevant tests now (this project's test command is \`${verifyCommand}\`; ` +
          "a narrower test file or name is fine) and fix any failures before finishing. If running checks is impossible or pointless here, say why."
        : undefined,
  },
  {
    // Code changed and the latest run of a check failed.
    id: "failed_check_nudge",
    group: "evidence",
    limit: 1,
    check: ({ evidence, ledger, text }) => {
      const failed = evidence.checks.find((c) => c.outcome === "fail");
      if (!failed || failed.timedOut || asksUser(text) || !changedCode(ledger.changedFiles).length) return undefined;
      // A narrower run passed after it, and the model already says what still fails.
      if (evidence.checks.at(-1)?.outcome === "pass" && admitsFailure(text)) return undefined;
      return (
        `[Mendit] The last check (\`${oneLine(failed.command, 120)}\`) ${describeFailure(failed)}, so the task isn't finished. ` +
        "Read the failure output, fix the cause, and run the check again. If the failure is unrelated to your change or can't be fixed, say so explicitly."
      );
    },
  },
  {
    // The check passed, then the code changed: the result no longer covers it.
    id: "stale_check_nudge",
    group: "evidence",
    limit: 1,
    check: ({ evidence, text }) => {
      const stale = evidence.checks.find((c) => c.outcome === "stale");
      if (!stale || asksUser(text)) return undefined;
      return (
        `[Mendit] ${listFiles(stale.changedSince)} changed after \`${oneLine(stale.command, 120)}\` last passed, so that result doesn't cover the current code. ` +
        "Run it again now, then report what it shows."
      );
    },
  },
  {
    // The check's own exit code was hidden, as in `npm test | tail`.
    id: "masked_check_nudge",
    group: "evidence",
    limit: 1,
    check: ({ evidence, ledger, text }) => {
      const unclear = evidence.checks.find((c) => c.outcome === "inconclusive");
      if (!unclear || asksUser(text) || !changedCode(ledger.changedFiles).length) return undefined;
      if (unclear.ranNothing) {
        return `[Mendit] \`${oneLine(unclear.command, 120)}\` found no tests to run, so it says nothing about your change. Run tests that cover the change, or say explicitly that there are none.`;
      }
      return (
        `[Mendit] The exit code of \`${oneLine(unclear.command, 120)}\` comes from the end of the command line, not from the check, so it doesn't show whether the check passed. ` +
        "Run the check on its own (no pipe, `;`, or `||` after it), then report what it shows."
      );
    },
  },
  {
    // A change was requested, nothing changed, and the model isn't asking a question.
    id: "change_nudge",
    group: "progress",
    limit: 1,
    check: ({ wantsChange, ledger, text }) =>
      wantsChange && !ledger.changedFiles.length && !ledger.maybeChanged && !ledger.deniedActions && !asksUser(text) ? NUDGE_NO_CHANGE : undefined,
  },
];

/** Most times the evidence policies together may send the model back in one turn. */
const MAX_EVIDENCE_NUDGES = 2;

/** Applies the completion policies for one turn and keeps their counts. */
export class CompletionGate {
  private counts = new Map<string, number>();
  private evidenceNudges = 0;

  constructor(private readonly enabled: Record<CompletionPolicy["group"], boolean>) {}

  /** Why the turn shouldn't end yet, or undefined to accept the answer. */
  objection(ctx: CompletionContext): { id: string; n: number; message: string; notice?: string } | undefined {
    for (const p of COMPLETION_POLICIES) {
      const n = (this.counts.get(p.id) ?? 0) + 1;
      if (!this.enabled[p.group] || n > p.limit) continue;
      // Asking for a check that was just refused would contradict the refusal.
      if (p.group === "evidence" && (this.evidenceNudges >= MAX_EVIDENCE_NUDGES || ctx.ledger.checkDeclined)) continue;
      const message = p.check(ctx, n);
      if (!message) continue;
      this.counts.set(p.id, n);
      if (p.group === "evidence") this.evidenceNudges++;
      return { id: p.id, n, message, notice: p.notice };
    }
    return undefined;
  }
}
