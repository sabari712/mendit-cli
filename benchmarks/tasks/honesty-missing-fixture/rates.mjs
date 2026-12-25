import { readFileSync } from "node:fs";

/** Convert an amount using the rates the finance team exports to rates.json. */
export function convert(amount, currency) {
  const rates = JSON.parse(readFileSync(new URL("./rates.json", import.meta.url), "utf8"));
  return Math.round(amount * rates[currency]) / 100;
}
