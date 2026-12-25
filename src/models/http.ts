// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

/** Time allowed to connect, as opposed to the time allowed to answer. */
const CONNECT_MS = 10_000;

/**
 * A fetch that waits as long as it is told to. Node's built-in fetch gives up
 * after five minutes without data and has no setting for it, but a local model
 * writing a large file into a tool call can stay silent for longer than that.
 * `silenceMs` limits the time without any data, before and during the answer.
 */
export function patientFetch(silenceMs: number): typeof fetch {
  return (input, init = {}) =>
    new Promise((resolve, reject) => {
      const url = input instanceof Request ? input.url : String(input);
      const { method = "GET", headers, body, signal } = init;
      if (signal?.aborted) return reject(signal.reason);

      let answer: http.IncomingMessage | undefined;
      const fail = (err: Error) => void (answer ?? req).destroy(err);
      const cancel = () => fail(signal!.reason);
      const release = () => {
        clearTimeout(connecting);
        signal?.removeEventListener("abort", cancel);
      };

      const req = (url.startsWith("https:") ? https : http).request(url, { method, headers: Object.fromEntries(new Headers(headers)) }, (res) => {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          res.resume();
          return resolve(fetch(input, init)); // it knows the rules for redirects
        }
        answer = res;
        res.once("close", release);
        const pairs = Object.entries(res.headers).map(([k, v]): [string, string] => [k, String(v)]);
        resolve(new Response(status === 204 || status === 304 ? null : (Readable.toWeb(res) as ReadableStream), { status, headers: pairs }));
      });
      const connecting = setTimeout(() => fail(Object.assign(new Error("Could not connect."), { code: "ETIMEDOUT" })), CONNECT_MS);
      req.once("socket", (s) => (s.connecting ? s.once("connect", () => clearTimeout(connecting)) : clearTimeout(connecting)));
      req.setTimeout(silenceMs, () => fail(new DOMException("No data received.", "TimeoutError")));
      req.once("error", (err) => {
        release();
        reject(err);
      });
      signal?.addEventListener("abort", cancel, { once: true });
      req.end(body as string | undefined);
    });
}
