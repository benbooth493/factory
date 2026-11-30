// Text helpers that keep Python's meaning: the scripts were ported from
// Python, and cards, commits and replies are judged line by line.

import { readFileSync } from "node:fs";

/** Split like Python's str.splitlines(): every line break, no empty last line. */
export function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Length in characters, not UTF-16 units: an emoji counts once. */
export function len(text: string): number {
  return [...text].length;
}

/** The first n characters, never half an emoji. */
export function head(text: string, n: number): string {
  return [...text].slice(0, n).join("");
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A file's text, or stdin when the path is "-". Throws when unreadable. */
export function readInput(path: string): string {
  return readFileSync(path === "-" ? 0 : path, "utf8");
}

/** Parsed JSON, or the raw text when it is not JSON. */
export function jsonOrText(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
