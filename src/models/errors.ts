// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { ProviderError, type ProviderErrorKind } from "./types.js";

/**
 * What went wrong, in the same terms for every provider. The adapters pass on
 * what their SDK reports; the decisions about kinds and wording are made here.
 */
export interface Source {
  /** Configured provider name. */
  provider: string;
  /** Name for messages, e.g. "Anthropic". */
  label: string;
}

export const cancelled = (provider?: string) => new ProviderError("Request cancelled.", "aborted", { provider });

export function timedOut(from: Source, limitMs: number): ProviderError {
  const message = `${from.label} sent nothing for ${Math.round(limitMs / 1000)}s. On slow hardware, raise model_options.request_timeout_ms.`;
  return new ProviderError(message, "timeout", { provider: from.provider });
}

export const endedEarly = (from: Source, cause?: unknown) =>
  new ProviderError(`${from.label} closed the connection before the reply was complete.`, "network", { provider: from.provider, cause });

const CONNECTION = /^(ECONN|EPIPE|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOST|ENET|UND_ERR_SOCKET|UND_ERR_CONNECT|ERR_STREAM_PREMATURE)/;

/** Whether an error, or anything that caused it, is a lost connection, a time limit, or a cancellation. */
export function connectionProblem(err: unknown): "network" | "timeout" | "aborted" | undefined {
  for (let e = err as { name?: string; code?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 5; e = e.cause as typeof e, depth++) {
    const code = String(e.code ?? "");
    if (e.name === "TimeoutError" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT") return "timeout";
    if (e.name === "AbortError") return "aborted";
    if (CONNECTION.test(code)) return "network";
  }
  return undefined;
}

export interface ApiFailure {
  status?: number;
  message: string;
  /** The error object from the response body or from inside the stream. */
  body?: unknown;
  headers?: Headers;
}

/** An error the provider itself reported, as an HTTP status or inside a stream that had already started. */
export function apiError(from: Source, f: ApiFailure): ProviderError {
  const { provider, label } = from;
  const body = f.body ? JSON.stringify(f.body) : "";
  // Quota ids and retry delays may be in the body rather than in the message.
  const full = `${f.message} ${body}`;
  const status = f.status ?? statusInBody(body);
  const retryAfterMs = retryDelay(f.headers, full);
  const detail = conciseApiMessage(f.message.replace(/^\d{3} /, ""));
  const error = (kind: ProviderErrorKind, message: string) => new ProviderError(message, kind, { status, provider, retryAfterMs });

  // Not every provider uses 401 for a wrong key, or 402 and 429 for an empty account.
  if (status === 400 && /api[ _-]?key/i.test(full) && /\b(?:in)?valid\b|incorrect|expired/i.test(full)) return error("auth", `${label} rejected the API key (400). Run \`mendit setup\` to update it.`);
  if (status === 402 || (status === 400 && /credit balance|insufficient (?:balance|credits)/i.test(full))) return error("quota", `${label} has no credit left (${status}): ${detail}`);

  switch (status) {
    case 401:
      return error("auth", `${label} rejected the API key (401). Run \`mendit setup\` to update it.`);
    case 403:
      return error("auth", `${label} denied access (403): ${detail}`);
    case 404:
      return error("not_found", `${label}: model or endpoint not found (404). Check the model name with \`mendit models\`.`);
    case 400:
    case 422:
      return error(/context|too long|too many tokens|maximum.*tokens|token limit/i.test(full) ? "context_length" : "bad_request", `${label} rejected the request: ${detail}`);
    case 429:
      if (/PerDay|per day|daily|insufficient_quota|credit balance|billing hard limit/i.test(full)) {
        return error("quota", `${label} quota exhausted (429): ${detail} This is a daily/billing limit — retrying now won't help. Try another model (/model), add billing, or try again later.`);
      }
      return error("rate_limit", `Rate limited by ${label} (429): ${detail}${/quota|billing|RESOURCE_EXHAUSTED|free_tier/i.test(full) ? " (free-tier or quota limit)" : ""}`);
    case 503:
    case 529:
      return error("overloaded", `${label} is overloaded (${status}): ${detail}`);
    default:
      return error(status && (status >= 500 || status === 408) ? "server" : "unknown", `${label} API error (${status ?? "?"}): ${detail}`);
  }
}

/** Errors inside a stream carry a code or a type where a response would have a status. */
function statusInBody(body: string): number | undefined {
  const code = body.match(/"(?:code|status)"\s*:\s*"?([45]\d\d)\b/)?.[1];
  if (code) return Number(code);
  if (/overloaded/i.test(body)) return 529;
  if (/rate_limit|RESOURCE_EXHAUSTED/i.test(body)) return 429;
  if (/invalid_request|context_length/i.test(body)) return 400;
  if (/api_error|server_error|internal|unavailable|timeout/i.test(body)) return 500;
  return undefined;
}

/** Pull a human sentence out of provider error bodies (often nested JSON). */
export function conciseApiMessage(raw: string): string {
  const inner = raw.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1];
  const text = (inner ? JSON.parse(`"${inner}"`) : raw).replace(/\s+/g, " ").trim();
  const first = text.split(/(?<=\.)\s/)[0];
  return (first.length > 20 ? first : text).slice(0, 240);
}

/** The wait a provider asks for: a header, "retryDelay":"39s", or "try again in 7m12.5s" in the message. */
function retryDelay(headers: Headers | undefined, message: string): number | undefined {
  const header = headers?.get("retry-after");
  if (header && Number.isFinite(Number(header))) return Number(header) * 1000;
  const m = message.match(/(?:(?:retry|try again) in |"retryDelay"\s*:\s*")(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)\s*(ms|s))?/i);
  if (!m || !(m[1] || m[2] || m[3])) return undefined;
  const [, h = 0, min = 0, n = 0, unit] = m;
  return Math.ceil(Number(h) * 3_600_000 + Number(min) * 60_000 + Number(n) * (unit === "ms" ? 1 : 1000));
}
