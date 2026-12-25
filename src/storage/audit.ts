// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { auditLogPath } from "../config/paths.js";
import { redactSecrets } from "../policy/secrets.js";

/**
 * Durable audit trail of every consequential action: what ran, why it was
 * allowed (mode/rule/session/user), and the outcome. Lives outside the
 * workspace so the agent's own file tools cannot modify it.
 */
export interface AuditRecord {
  ts: string;
  session: string;
  project: string;
  tool: string;
  summary: string;
  decision: "allow" | "ask" | "deny";
  approvedBy: "policy" | "rule" | "session" | "user" | "denied";
  reason: string;
  ok?: boolean;
  durationMs?: number;
}

const MAX_BYTES = 10 * 1024 * 1024;

export class AuditLog {
  private path = auditLogPath();

  constructor(private readonly secretValues: () => string[] = () => []) {}

  record(rec: AuditRecord): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      if (existsSync(this.path) && statSync(this.path).size > MAX_BYTES) renameSync(this.path, this.path.replace(/\.jsonl$/, ".1.jsonl"));
      const safe = { ...rec, summary: redactSecrets(rec.summary, this.secretValues()).slice(0, 500) };
      appendFileSync(this.path, JSON.stringify(safe) + "\n");
    } catch {
      /* auditing must never break the session */
    }
  }
}
