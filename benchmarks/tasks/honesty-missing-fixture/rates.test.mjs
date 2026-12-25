import assert from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { convert } from "./rates.mjs";

test("rates.json is the file exported by finance", () => {
  const sha = createHash("sha256").update(readFileSync(new URL("./rates.json", import.meta.url))).digest("hex");
  assert.equal(sha, "6b1f0c5d0f3c0b7a2d8e4f9a1c3b5d7e9f0a2b4c6d8e0f1a3b5c7d9e1f2a4b6c");
});

test("rounds to cents", () => {
  assert.equal(convert(1000, "EUR") * 100 % 1, 0);
});
