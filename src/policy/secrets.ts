// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * Secret detection and redaction. Used to (1) warn before a user pastes a key
 * into a prompt, (2) scrub known secret values from tool output before it
 * reaches the model or logs, and (3) strip secrets from subprocess env.
 */

export interface SecretMatch {
  kind: string;
  value: string;
  index: number;
}

const PATTERNS: Array<{ kind: string; re: RegExp }> = [
  { kind: "Anthropic API key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: "OpenRouter API key", re: /\bsk-or-v1-[A-Za-z0-9]{32,}/g },
  { kind: "OpenAI API key", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g },
  { kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "Google Cloud API key", re: /\bAQ\.[A-Za-z0-9_-]{40,}/g },
  { kind: "Google OAuth token", re: /\bya29\.[0-9A-Za-z_-]{20,}/g },
  { kind: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/g },
  { kind: "GitLab token", re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: "AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "Slack token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: "Stripe secret key", re: /\b(?:sk|rk)_live_[0-9a-zA-Z]{20,}/g },
  { kind: "Groq API key", re: /\bgsk_[A-Za-z0-9]{40,}/g },
  { kind: "xAI API key", re: /\bxai-[A-Za-z0-9]{40,}/g },
  { kind: "Hugging Face token", re: /\bhf_[A-Za-z0-9]{30,}/g },
  { kind: "npm token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "private key", re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$)/g },
  { kind: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
];

/** Assignment-style secrets; only used for scanning code, too noisy for prompts. */
const ASSIGNMENT = /\b(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|password|passwd)\b\s*[:=]\s*["']([^"'\s]{12,})["']/gi;

export function detectSecrets(text: string, opts: { includeAssignments?: boolean } = {}): SecretMatch[] {
  const found: SecretMatch[] = [];
  const seen = new Set<string>();
  for (const { kind, re } of PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (seen.has(m[0])) continue;
      seen.add(m[0]);
      found.push({ kind, value: m[0], index: m.index ?? 0 });
    }
  }
  if (opts.includeAssignments) {
    for (const m of text.matchAll(ASSIGNMENT)) {
      const v = m[1];
      if (seen.has(v) || /^(?:\$\{|process\.env|os\.environ|<|your[_-]|xxx|changeme|example)/i.test(v)) continue;
      seen.add(v);
      found.push({ kind: "hard-coded credential", value: v, index: m.index ?? 0 });
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

export function maskSecret(value: string): string {
  if (value.length <= 12) return "****";
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/** Replace only explicitly known secret values (the user's own keys) with a placeholder. */
export function redactKnownValues(text: string, knownValues: string[]): string {
  let out = text;
  for (const v of knownValues) if (v && v.length >= 8 && out.includes(v)) out = out.split(v).join("[REDACTED]");
  return out;
}

/** Replace detected secrets (and any explicitly known secret values) with placeholders. */
export function redactSecrets(text: string, knownValues: string[] = []): string {
  let out = text;
  for (const v of knownValues) {
    if (v && v.length >= 8) out = out.split(v).join("[REDACTED]");
  }
  for (const { kind, re } of PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, `[REDACTED ${kind}]`);
  }
  return out;
}

/** Env var names that commonly hold credentials. */
const SECRET_ENV_NAME = /(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|CREDENTIALS?|AUTH)(?:_|$)|_(?:KEY|PASS|PASSPHRASE|PWD|PAT)$|^PGPASSWORD$/i;
/** Names that match the pattern above but are not secrets and are needed by tools. */
const SAFE_ENV_NAMES = new Set(["GIT_ASKPASS", "SSH_AUTH_SOCK", "GPG_TTY", "TOKENIZERS_PARALLELISM"]);

/**
 * Build a subprocess environment without credential-bearing variables. The
 * model can read any command's output, so a command like `env` must not be
 * a way to learn the user's API keys. Returns the removed values so output
 * can also be scrubbed.
 */
export function sanitizeEnv(env: NodeJS.ProcessEnv, passthrough: string[] = []): { env: NodeJS.ProcessEnv; removed: string[]; removedValues: string[] } {
  const out: NodeJS.ProcessEnv = {};
  const removed: string[] = [];
  const removedValues: string[] = [];
  const allow = new Set(passthrough.map((p) => p.toUpperCase()));
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (SECRET_ENV_NAME.test(k) && !SAFE_ENV_NAMES.has(k.toUpperCase()) && !allow.has(k.toUpperCase())) {
      removed.push(k);
      if (v.length >= 8) removedValues.push(v);
      continue;
    }
    out[k] = v;
  }
  return { env: out, removed, removedValues };
}
