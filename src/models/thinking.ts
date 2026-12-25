// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { AssistantMessage, StreamEvent } from "./types.js";

const OPEN = /^\s*<think(?:ing)?>/;
const CLOSE = /<\/think(?:ing)?>\s*/;
/** The start of a tag that may go on in the next piece of text. */
const PARTIAL_CLOSE = /<(?:\/(?:t(?:h(?:i(?:n(?:k(?:i(?:n(?:g)?)?)?)?)?)?)?)?)?$/;

const mayOpen = (text: string) => ["<think>", "<thinking>"].some((tag) => tag.startsWith(text.trimStart()));

/**
 * Some local servers send a model's reasoning as part of the answer, between
 * <think> tags. Report it as reasoning, so that it isn't shown as an answer
 * and doesn't fill up the history.
 */
export async function* separateThinking(events: AsyncIterable<StreamEvent>): AsyncIterable<StreamEvent> {
  let at: "start" | "thinking" | "gap" | "answer" = "start";
  let held = "";
  for await (const ev of events) {
    if (ev.type === "text" && at !== "answer") {
      held += ev.delta;
      if (at === "start") {
        if (mayOpen(held)) continue;
        const open = held.match(OPEN);
        at = open ? "thinking" : "answer";
        if (open) held = held.slice(open[0].length);
      }
      if (at === "thinking") {
        const close = held.match(CLOSE);
        const end = close ? close.index! : (held.match(PARTIAL_CLOSE)?.index ?? held.length);
        if (end) yield { type: "reasoning", delta: held.slice(0, end) };
        held = held.slice(close ? end + close[0].length : end);
        if (!close) continue;
        at = "gap";
      }
      // Blank lines between the reasoning and the answer.
      if (at === "gap") {
        held = held.trimStart();
        if (!held) continue;
        at = "answer";
      }
      yield { type: "text", delta: held };
      held = "";
      continue;
    }
    if (ev.type === "done") {
      if (held) yield { type: at === "thinking" ? "reasoning" : "text", delta: held };
      yield { ...ev, message: withoutThinking(ev.message) };
      return;
    }
    yield ev;
  }
  if (held) yield { type: at === "thinking" ? "reasoning" : "text", delta: held };
}

/** Move reasoning out of the answer. The opening tag may be missing, when it is part of the model's prompt. */
export function withoutThinking(message: AssistantMessage): AssistantMessage {
  const { content } = message;
  const open = content.match(OPEN);
  const start = open?.[0].length ?? 0;
  const rest = content.slice(start);
  const close = open ? rest.match(CLOSE) : rest.match(/^[ \t]*<\/think(?:ing)?>[ \t]*(?:\n\s*|$)/m);
  if (!open && (!close || (rest.slice(0, close.index).match(/^\s*```/gm)?.length ?? 0) % 2)) return message;
  const thought = close ? rest.slice(0, close.index) : rest;
  return {
    ...message,
    content: close ? rest.slice(close.index! + close[0].length) : "",
    reasoning: [message.reasoning, thought.trim()].filter(Boolean).join("\n") || undefined,
    native: undefined,
  };
}
