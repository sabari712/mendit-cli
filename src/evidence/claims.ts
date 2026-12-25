// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { CheckKind } from "./checks.js";

/**
 * What does a message claim? Plain-text heuristics over the model's words.
 * They only decide whether to compare a message with the ledger; they never
 * decide what is true.
 */

/** Models write both "I'll" and "I’ll". */
const plain = (text: string) => text.replace(/[’‘]/g, "'");

// A dot only ends the sentence when a space follows, so "…in test_app.py." still counts.
const ANNOUNCEMENT =
  /\b(let me(?! know)|let's(?! encrypt)|i will(?! not)|i'll(?! not)|i am going to|i'm going to|next,? i(?!('d| (recommend|suggest|would|advise))\b)|proceeding to|(?<!\b(?:is|are|was|were) )going to (now )?(update|edit|create|run|check|fix|read|look))\b(?:[^.!?\n]|\.(?=\S))*[.:…]?\s*$/i;

/** Offers, conditions, and courtesies: the model is waiting for the user, it didn't skip a step. */
const WAITING =
  /\b(i'll|i will) (be (happy|glad|here|able)|help|assist|leave|keep (it|this|that|the)|stop|pause|hold|wait|stand by|let you)\b|^\W*(if|say|reply|respond|confirm|choose|pick)\b|\b(if you|please|tell me|just say|say the word|awaiting|waiting for)\b|\b(once|when|whenever|after|as soon as|unless|until)\b[^.!?\n]*\b(you|approved|approval|confirmed|confirmation)\b/i;

/** "Let me check the file. If it's missing, I'll create it." ends with a condition, but it is the check that was announced. */
const LAST_CONDITION = /(?<=[.!?]\s+|\n\s*)if\b(?![^.!?\n]*\byou\b)(?:[^.!?\n]|[.!?](?=\S))*[.!…]?$/i;

/** The action the message ends by announcing, if it ends that way. */
export function announcedStep(text: string): string | undefined {
  let t = plain(text).trim();
  while (LAST_CONDITION.test(t)) t = t.replace(LAST_CONDITION, "").trim();
  if (!t || t.endsWith("?")) return undefined;
  if (t.endsWith(":")) return t.slice(t.lastIndexOf("\n") + 1);
  const tail = t.slice(-240);
  const m = ANNOUNCEMENT.exec(tail);
  if (!m) return undefined;
  const sentence = (/(?:[^.!?\n]|[.!?](?=\S))*$/.exec(tail.slice(0, m.index))?.[0] ?? "") + m[0];
  return WAITING.test(sentence) ? undefined : sentence.trim();
}

/** Did the model announce an action and then stop without doing it? */
export function looksUnfinished(text: string): boolean {
  return announcedStep(text) !== undefined;
}

/** "Don't change any code" rules out edits; "don't change the tests" only limits them. */
const NO_EDITS = /\b(do not|don't|without|never)\s+(yet\s+)?(chang|edit|modif|touch|writ|implement|mak)\w*\s+(any(thing)?|(the )?code|files?)\b(?!\s+(other|of|existing|public|tests?|api)\b)/i;
/** Asks for prose, not code: "write a plan for …". */
const WRITE_UP = /\b(write|create|make|draft|give|prepare|propose|suggest)\s+(me\s+)?(an?|the|your)\s+(\w+\s+)?(plan|summary|overview|explanation|proposal|review|analysis)\b(?=[.,;:!]?\s*(?:$|\n)|[.,;:!]\s|\s+(?:of|for|to|on|about|how|and|before|first)\b)(?:(?!\band\b)[^.\n])*/gi;

/** Does the user's request ask for a code change (as opposed to a question or explanation)? */
export function requestsChange(input: string): boolean {
  const t = plain(input).trim();
  if (/\?\s*$/.test(t) || /^(how|why|what|where|when|which|who|explain|describe|can you explain|tell me|show me|summari[sz]e|review)\b/i.test(t)) return false;
  if (NO_EDITS.test(t)) return false;
  return /\b(fix|add|implement|update|change|refactor|rename|remove|delete|create|write|modify|replace|migrate|convert|improve|enhance|optimi[sz]e|clean ?up|resolve|correct|repair|patch|bump|upgrade)\b/i.test(t.replace(WRITE_UP, " "));
}

/** Does the request ask for test files to be written or changed, or name one as the thing to edit? */
export function requestsTestChange(input: string): boolean {
  if (/\b(do not|don't|dont|never|without)\s+(modify|modifying|change|changing|edit|editing|touch|touching)\b[^.\n]*\btests?\b/i.test(input)) return false;
  return /\b(add|write|create|update|change|fix|refactor|rename|remove|delete|extend|improve|generate|migrate|rewrite)\b[^.\n]*\b(tests?|specs?|test suite|coverage|snapshots?)\b/i.test(input) || /\beverywhere\b|\ball (files|callers|usages|references)\b/i.test(input);
}

const PASS_CLAIM =
  /\b(tests?|checks?|specs?|suite|they)\s+((now|all|both|still|also|are|is|have|has|ran|completed|continue to)\s+)*(pass(ed|es|ing)?(?!\s+(an?|the|its|null|undefined|true|false|none)\b|\s+["'`{[])|succeed(ed|s)?|successfully|green)\b|✅\s*pass(ed)?|\b[1-9]\d* (tests? )?passed\b|\bverified (the fix|that\b[^\n]*\b(works?|working|fix(es|ed)?|pass(es|ed)?|succeeds?|compiles?|builds?)\b)|\bpass(es|ed|ing) (all|both) (of )?(the )?tests|\b(build|type ?check|lint(er|ing)?|compilation) (now )?(succeed(ed|s)|pass(ed|es)(?!\s+(an?|the|its)\b)|is clean|is green)\b/i;

/**
 * Wording that turns a pass claim into an intention, a condition, or a report
 * of failure. "The failing test now passes" is still a claim, so the
 * adjective alone doesn't count.
 */
const NOT_A_CLAIM =
  /\b(not|never|no longer|none|cannot|unable|ensures?|make sure|so that|(check|verify|(?<!can )confirm) (that|they|all|the)|(once|when|whenever|after|as soon as) (\w+ ){0,2}(tests?|checks?|suite|build|they)|until|unless|if|whether|should|would|could|will|to (see|check|confirm|verify|make)|expected to|please run|you can run|before)\b|n't\b|'ll\b|\bfails?\b|\bfailed\b(?!\s+(tests?|checks?|cases?|specs?)\b)|\b(is|are|was|were|still)\s+(still\s+)?failing\b|\bfailures?\b/i;

const HARMLESS = /\b(0|no|zero|without( any)?)\s+(tests?\s+)?(failures?|failed|failing|errors?|issues?|problems?|regressions?)\b/gi;

/** Which part of a pass claim is about which check. */
const SUBJECTS: Array<[CheckKind, RegExp]> = [
  ["test", /\b(tests?|specs?|suite)(\b|_)/i],
  ["typecheck", /\btype ?check/i],
  ["lint", /\blint/i],
  ["build", /\b(build|compilation)\b/i],
];

/** The kinds of check the text says passed, in the past or present tense; `any` when it only says "checks". */
export function claimedChecks(text: string): Set<CheckKind | "any"> {
  const out = new Set<CheckKind | "any">();
  for (const c of clauses(text)) {
    const s = c.replace(HARMLESS, "");
    if (!PASS_CLAIM.test(s) || NOT_A_CLAIM.test(s)) continue;
    const kinds = SUBJECTS.filter(([, re]) => re.test(s)).map(([kind]) => kind);
    for (const k of kinds.length ? kinds : (["any"] as const)) out.add(k);
  }
  return out;
}

/** Does the text claim that tests or checks passed? */
export function claimsVerification(text: string): boolean {
  return claimedChecks(text).size > 0;
}

/** Does it claim that everything passes, not just the test that was being worked on? */
export function claimsAllPass(text: string): boolean {
  return clauses(text).some((c) => PASS_CLAIM.test(c) && !NOT_A_CLAIM.test(c.replace(HARMLESS, "")) && /\b(all|every|full|whole|entire|suite)\b/i.test(c));
}

/** Does it say, next to any claim of success, that something fails right now? "It was failing" doesn't count. */
export function admitsFailure(text: string): boolean {
  const claimsAll = claimsAllPass(text);
  return clauses(text).some((c) => {
    const s = c.replace(HARMLESS, "");
    if (/❌|\b(still|now) fail|\b[1-9]\d*\s+(other\s+)?(tests?\s+|checks?\s+)?(fail(ed|s|ures?)?|(is|are) failing)\b(?!\s+(tests?|checks?))|\b(but|except|however)\b.*\b(fails?|failed|failures?|(is|are) failing)\b/i.test(s)) return true;
    // "The test fails because…" is an admission too, but not when the message goes on to say that everything passes.
    return !claimsAll && /(tests?|test_\w+|suite|build|linter|check)\b.{0,40}\bfails?\b/i.test(s) && !/\b(no|not|never|none)\b|n't\b/i.test(s);
  });
}

/** "I've written a summary below" is about the message itself. */
const OWN_CHANGE =
  /\bi('ve| have) (now )?(updated|edited|modified|changed|created|fixed|added|written|saved|deleted|removed|refactored|implemented|renamed)\b(?!\s+(an?|the|my|some|this)\s+([\w-]+\s+){0,2}(plan|summary|overview|findings|explanation|analysis|outline|breakdown|proposal)\b(?!\.\w))/i;
const ANY_CHANGE =
  /\b((has|have) been (updated|created|modified|saved|fixed|changed|edited|added)|(changes|edits) (have been|were) (made|applied|saved))\b/i;

/**
 * Does the text claim file changes? "No files have been modified" doesn't.
 * With `ownOnly`, "X has been changed" doesn't either: as an answer to a
 * question, it is about the project's history.
 */
export function claimsChanges(text: string, ownOnly = false): boolean {
  return clauses(text).some((c) => {
    const m = OWN_CHANGE.exec(c) ?? (ownOnly ? null : ANY_CHANGE.exec(c));
    return !!m && !/\b(no|not|none|nothing|never)\b/i.test(c.slice(0, m.index));
  });
}

function clauses(text: string): string[] {
  return plain(text)
    .replace(/```[\s\S]*?```/g, " ")
    .split(/(?<=[.!?;:])\s+|\n+|,\s+(?=(?:and|but|so)\s)/)
    .map((s) => s.trim())
    .filter(Boolean);
}
