// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import type { Theme } from "../theme.js";

/** What the start screen says about the program and the project. */
export interface HomeInfo {
  version: string;
  author: string;
  /** Of the copyright. */
  year: string;
  /** The project folder, and its branch once that is known. */
  place: string;
}

const TIPS = [
  "Press F2 to switch between local and cloud models",
  "Type @ to attach a file, for example @src/app.ts",
  "Start a line with ! to run a command yourself",
  "/undo takes back everything the last request changed",
  "Shift+Tab switches to plan mode, which only looks and proposes",
  "Ctrl+P opens a file next to the conversation",
  "/keys add saves another API key that takes over when the first runs out",
  "/verify runs your tests and offers to fix what fails",
  "/init writes a MENDIT.md, so Mendit knows how your project works",
  "Attach a screenshot with @picture.png to show what looks wrong",
];

export const randomTip = (): string => TIPS[Math.floor(Math.random() * TIPS.length)];

export function tipLine(t: Theme, tip: string): string {
  return `${t.accent(t.sym.tool)} ${t.accent("Tip")}  ${t.dim(tip)}`;
}
