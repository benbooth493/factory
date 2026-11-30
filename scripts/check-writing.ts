#!/usr/bin/env node
/**
 * Lint text against factory's writing standard (docs/writing-standard.md).
 *
 * Usage:
 *   check-writing.ts commit  <file|->
 *   check-writing.ts pr      <file|-> [--title "PR title"]
 *   check-writing.ts card    <file|-> [--title "Card title"]
 *   check-writing.ts comment <file|->
 *
 * Prints one `file:line: problem` per failure and exits 1; exits 0 when clean,
 * 2 on bad usage. Only the mechanical rules are checked; plain-words judgement
 * is for the writer (and the humanizer skill).
 */

import { parseArgs } from "node:util";
import { escapeRegExp, len, readInput, splitLines } from "./lib/text.ts";

const SUBJECT_MAX = 72;
const CARD_TITLE_MAX = 80;
const WRAP = 72;

export const BANNED = [
  "this pr aims to", "this commit aims to", "this change aims to", "aims to",
  "in order to", "successfully", "seamless", "seamlessly", "robust",
  "comprehensive", "leverage", "utilize", "delve", "cutting-edge",
  "game-changer", "world-class", "best-in-class", "state-of-the-art",
  "it's worth noting", "it is worth noting", "please note that", "as an ai",
];

// First words that show a subject is not imperative. "-ed"/"-ing" are caught
// by suffix; third-person "-s" only for common verbs, so "Docs: ..." is fine.
const NOT_VERBS_ED = new Set(["need", "embed", "seed", "feed", "speed", "shed", "bed", "red", "shred", "breed", "proceed", "exceed", "succeed"]);
const NOT_VERBS_ING = new Set(["bring", "string", "ring", "sing", "spring", "wing", "swing", "sting", "king", "thing", "ping"]);
const THIRD_PERSON = new Set([
  "adds", "fixes", "updates", "removes", "changes", "makes", "uses", "moves",
  "renames", "implements", "introduces", "improves", "refactors", "creates",
  "deletes", "handles", "allows", "ensures", "supports", "bumps", "cleans",
  "converts", "enables", "disables", "extracts", "replaces", "reverts",
  "simplifies", "splits", "merges", "drops", "tweaks", "corrects", "prevents",
]);
const PREFIX = /^[a-z]+(\([^)]*\))?!?:\s*/; // conventional-commit type(scope):
const CLOSES = /\b(closes|fixes|resolves|refs)\s+([\w.-]+\/[\w.-]+)?#\d+/i;
const CHECKBOX = /^\s*[-*]\s+\[[ xX]\]\s+\S/;
const TRAILER = /^[A-Za-z][A-Za-z-]*:\s/;
const FENCE = /^\s*```/;

const PR_SECTIONS = [["Why"], ["What changed"], ["Acceptance criteria"]];
const CARD_SECTIONS = [["Problem", "What is happening"], ["Acceptance criteria"]];

export type Kind = "commit" | "pr" | "card" | "comment";
const KINDS: readonly string[] = ["commit", "pr", "card", "comment"];
/** [line number, message]; line 0 is the title or the whole text. */
export type Problem = [line: number, message: string];

// A phrase counts when no letter, digit, underscore or hyphen touches it.
const EDGE = "[\\p{L}\\p{N}_-]";
const BANNED_RE = BANNED.map((phrase) => new RegExp(`(?<!${EDGE})${escapeRegExp(phrase)}(?!${EDGE})`, "u"));

/** Blank out fenced blocks and inline code so prose rules skip them. */
function stripCode(lines: string[]): string[] {
  let fenced = false;
  return lines.map((line) => {
    if (FENCE.test(line)) {
      fenced = !fenced;
      return "";
    }
    return fenced ? "" : line.replace(/`[^`]*`/g, "");
  });
}

function bannedPhrases(lines: string[]): Problem[] {
  const found: Problem[] = [];
  stripCode(lines).forEach((line, i) => {
    const low = line.toLowerCase();
    const taken: Array<[number, number]> = [];
    BANNED.forEach((phrase, p) => { // longer phrases come first in BANNED
      const m = BANNED_RE[p]!.exec(low);
      if (!m) return;
      const start = m.index, end = m.index + m[0].length;
      if (taken.some(([s, e]) => s <= start && end <= e)) return; // "this pr aims to" hides "aims to"
      taken.push([start, end]);
      found.push([i + 1, `banned phrase "${phrase}"`]);
    });
  });
  return found;
}

function checkSubject(subject: string, line: number, limit = SUBJECT_MAX): Problem[] {
  if (!subject.trim()) return [[line, "subject is empty"]];
  const problems: Problem[] = [];
  if (subject !== subject.trim()) problems.push([line, "subject has leading or trailing whitespace"]);
  if (len(subject) > limit) problems.push([line, `subject is ${len(subject)} chars; keep it to ${limit}`]);
  if (subject.trimEnd().endsWith(".")) problems.push([line, "subject ends with a period"]);
  const words = subject.trim().replace(PREFIX, "").split(/\s+/).filter(Boolean);
  const first = (words[0] ?? "").toLowerCase().replace(/^[,:;]+|[,:;]+$/g, "");
  if ((first.endsWith("ed") && !NOT_VERBS_ED.has(first) && first.length > 3)
    || (first.endsWith("ing") && !NOT_VERBS_ING.has(first) && first.length > 4)
    || THIRD_PERSON.has(first)) {
    problems.push([line, `subject starts with "${words[0]}"; use the imperative ("Add", "Fix", "Remove")`]);
  }
  return problems;
}

function checkCommit(lines: string[]): Problem[] {
  // Git drops '#' comment lines and trailing blank lines; do the same.
  const numbered = lines.map((l, i): [number, string] => [i + 1, l]).filter(([, l]) => !l.startsWith("#"));
  while (numbered.length && !numbered.at(-1)![1].trim()) numbered.pop();
  while (numbered.length && !numbered[0]![1].trim()) numbered.shift();
  const [top, second] = numbered;
  if (!top) return [[1, "commit message is empty"]];
  const problems = checkSubject(top[1], top[0]);
  if (second && second[1].trim()) problems.push([second[0], "leave a blank line after the subject"]);
  let fenced = false;
  for (const [n, line] of numbered.slice(1)) {
    if (FENCE.test(line)) fenced = !fenced;
    if (fenced || line.startsWith("    ") || TRAILER.test(line)) continue;
    if (len(line) > WRAP && line.trim().includes(" ") && !line.includes("://")) {
      problems.push([n, `body line is ${len(line)} chars; wrap at ${WRAP}`]);
    }
  }
  return problems.concat(bannedPhrases(lines.map((l) => (l.startsWith("#") ? "" : l))));
}

function headings(lines: string[]): Array<[number, string]> {
  const out: Array<[number, string]> = [];
  stripCode(lines).forEach((l, i) => {
    if (/^#{2,3}\s+\S/.test(l)) out.push([i + 1, l.replace(/^#{2,3}\s+/, "").trim().replace(/:+$/, "").toLowerCase()]);
  });
  return out;
}

function sectionBody(lines: string[], start: number): string[] {
  const rest = lines.slice(start);
  const end = rest.findIndex((line) => /^#{1,3}\s+\S/.test(line));
  return end === -1 ? rest : rest.slice(0, end);
}

function checkSections(lines: string[], required: string[][]): Problem[] {
  const problems: Problem[] = [];
  const found = headings(lines);
  const names = found.map(([, name]) => name);
  for (const options of required) {
    if (!options.some((o) => names.includes(o.toLowerCase()))) problems.push([0, `missing section "## ${options[0]}"`]);
  }
  for (const [n, name] of found) {
    if (name === "acceptance criteria" && !sectionBody(lines, n).some((l) => CHECKBOX.test(l))) {
      problems.push([n, 'acceptance criteria need at least one "- [ ]" item']);
    }
  }
  return problems;
}

function checkTitle(title: string | undefined, limit: number, card: boolean): Problem[] {
  if (title === undefined) return [];
  if (!card) return checkSubject(title, 0, limit);
  if (!title.trim()) return [[0, "title is empty"]];
  const problems: Problem[] = [];
  if (len(title) > limit) problems.push([0, `title is ${len(title)} chars; keep it to ${limit}`]);
  if (title.trimEnd().endsWith(".")) problems.push([0, "title ends with a period"]);
  if (/^\s*#?\d+\b/.test(title)) problems.push([0, "title starts with an issue number; drop it"]);
  return problems;
}

function checkPr(lines: string[], title?: string): Problem[] {
  const problems = checkTitle(title, SUBJECT_MAX, false);
  if (!stripCode(lines).some((l) => CLOSES.test(l))) problems.push([0, 'missing "Closes #N" (or "Refs #N" for partial work)']);
  return problems.concat(checkSections(lines, PR_SECTIONS), bannedPhrases(lines));
}

function checkCard(lines: string[], title?: string): Problem[] {
  return checkTitle(title, CARD_TITLE_MAX, true).concat(checkSections(lines, CARD_SECTIONS), bannedPhrases(lines));
}

function checkComment(lines: string[]): Problem[] {
  return lines.some((l) => l.trim()) ? bannedPhrases(lines) : [[1, "comment is empty"]];
}

export function check(kind: Kind, text: string, title?: string): Problem[] {
  const lines = splitLines(text);
  if (kind === "commit") return checkCommit(lines);
  if (kind === "pr") return checkPr(lines, title);
  if (kind === "card") return checkCard(lines, title);
  return checkComment(lines);
}

function usage(message: string): number {
  console.error(`check-writing: ${message}`);
  console.error('usage: check-writing.ts commit|pr|card|comment <file|-> [--title "..."]');
  return 2;
}

export function main(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { title: { type: "string" } } });
  } catch (e) {
    return usage((e as Error).message);
  }
  const [kind, file, ...extra] = parsed.positionals;
  const title = parsed.values.title;
  if (!kind || !KINDS.includes(kind)) return usage(`kind must be one of ${KINDS.join(", ")}`);
  if (!file || extra.length) return usage("give one file, or - for stdin");
  if (title !== undefined && kind !== "pr" && kind !== "card") return usage("--title only applies to pr and card");
  const name = file === "-" ? "<stdin>" : file;
  let text: string;
  try {
    text = readInput(file);
  } catch (e) {
    console.error(`check-writing: ${(e as Error).message}`);
    return 2;
  }
  const problems = check(kind as Kind, text, title).sort((a, b) => a[0] - b[0]);
  for (const [line, msg] of problems) {
    const onTitle = line === 0 && (msg.startsWith("title") || msg.startsWith("subject"));
    console.log(`${onTitle ? "title" : line ? `${name}:${line}` : name}: ${msg}`);
  }
  return problems.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
