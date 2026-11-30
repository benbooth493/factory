#!/usr/bin/env node
/**
 * lint-cards.ts — flag cards whose acceptance criteria a lane can't check.
 *
 * A Build lane can't ask questions. A card that says "should work better" gets
 * built on a guess. This finds those cards before they are dispatched, with the
 * same answer every time (no model involved): rules, not judgement.
 *
 * Usage:
 *   lint-cards.ts                    lint Ready cards (via board.sh + gh issue view)
 *   lint-cards.ts --backlog          Ready and Backlog
 *   lint-cards.ts --issue 12 --issue 15
 *   lint-cards.ts --cards file.json  lint a JSON array of {number,title,body,labels}
 *   add --json for machine output (the board skill reads this)
 *
 * Problems, one code each:
 *   no-criteria      no checklist and no "Acceptance criteria" section
 *   empty-criteria   the section is there but has nothing in it
 *   vague            a criterion leans on a weasel word ("should work", "better", "etc")
 *   not-observable   a criterion names no outcome anyone could see or measure
 *   no-repro         a bug with no steps to reproduce
 *   multiple-asks    the title asks for several unrelated things
 *   too-big          more criteria than lint.max_criteria (default 8)
 *
 * Exit codes: 0 every card is clear, 1 at least one card has a problem,
 * 2 bad usage, config or GitHub failure.
 *
 * Config (.claude/factory.json, optional):
 *   "lint": {"max_criteria": 8, "extra_vague_words": ["snappy"], "columns": ["ready"]}
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type Config, configPath, readConfig } from "./lib/config.ts";
import { escapeRegExp, head, isRecord, splitLines } from "./lib/text.ts";

// Weasel words that never say when a card is done.
const VAGUE = [
  "should work", "works?(?: fine| well| correctly| properly)?\\s*$", "properly", "correctly",
  "etc\\.?", "and so on", "as expected", "as needed", "user[- ]friendly", "intuitive",
  "seamless(?:ly)?", "tbd", "todo:", "if possible", "somehow", "and more",
];
// Comparatives are fine with a number next to them ("under 200 ms faster").
const UNMEASURED = new RegExp("\\b(?:" + [
  "better", "improve[sd]?", "improvements?", "faster", "quick(?:er|ly)?", "snappier",
  "nicer?", "robust", "polish(?:ed)?", "modern", "clean(?:er)? up", "cleaner", "smoother",
  "more (?:reliable|stable|responsive)", "optimi[sz]ed?",
].join("|") + ")\\b", "i");
const NUMBER = /\d/;

// Something a tester could point at: a number, a literal, a path or URL, a
// Given/When/Then, or a verb that names a visible result.
const OBSERVABLE = new RegExp(
  "\\d|`[^`]+`|\"[^\"]+\"|'[^']+'|https?://|(?:^|\\s)/\\w|\\bgiven\\b|\\bwhen\\b.*\\bthen\\b|"
  + "\\b(?:returns?|shows?|displays?|renders?|responds?|redirects?|logs?|emits?|fails?|errors?|"
  + "contains?|equals?|exits?|creates?|deletes?|removes?|sends?|appears?|disappears?|visible|"
  + "hidden|lists?|prints?|writes?|reads?|matches|rejects?|accepts?|saves?|stores?|loads?|"
  + "opens?|closes?|disabled|enabled|navigates?|highlights?|sorts?|filters?|counts?|"
  + "passes|blocks?|allows?|denies|raises?|throws?|status|message|toast|banner|"
  + "downloads?|uploads?|links?|persist(?:s|ed)?|retries|times? out|switch(?:es)?|turns?|changes?|"
  + "increments?|decrements?|includes?|excludes?|skips?|marks?|sets?|becomes?)\\b",
  "i",
);

const ASK_VERBS = new Set([
  "add", "fix", "remove", "update", "make", "implement", "support", "refactor", "change",
  "create", "migrate", "rename", "improve", "allow", "show", "build", "replace", "delete",
  "move", "redesign", "rewrite", "upgrade", "introduce", "enable", "disable",
]);

const CRITERIA_HEADING = /^\s*(?:#{1,6}\s*|\*\*)\s*(?:acceptance criteria|definition of done|done when)\b/i;
const ANY_HEADING = /^\s*(?:#{1,6}\s+\S|\*\*[^*]+\*\*\s*$)/;
const ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.*\S)\s*$/;
const CHECKBOX = /^\s*[-*+]\s+\[[ xX]\]\s*(.*\S)\s*$/;
const REPRO = /steps to reproduce|\brepro(?:duce|duction)?\b|to reproduce|\bsteps:/i;

export type Card = { number?: number; title?: string | null; body?: string | null; labels?: unknown[]; column?: string };
export type Problem = { code: string; detail: string };
export type LintConfig = { max_criteria?: number; extra_vague_words?: string[]; columns?: string[] };

class Fatal extends Error {}

function stripFences(body: string): string[] {
  let fenced = false;
  return splitLines(body).filter((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      return false;
    }
    return !fenced;
  });
}

/** The card's criteria; [] for an empty section; null when there is none at all. */
function criteria(body: string): string[] | null {
  const lines = stripFences(body);
  const at = lines.findIndex((line) => CRITERIA_HEADING.test(line));
  if (at !== -1) {
    const items: string[] = [];
    for (const after of lines.slice(at + 1)) {
      const m = ITEM.exec(after);
      if (ANY_HEADING.test(after) && !m) break;
      if (m) items.push(m[1]!);
    }
    return items;
  }
  const boxes = lines.flatMap((line) => CHECKBOX.exec(line)?.[1] ?? []);
  return boxes.length ? boxes : null;
}

function labelsOf(card: Card): string[] {
  return (card.labels ?? []).map((l) => String(isRecord(l) ? l.name : l).toLowerCase());
}

function isBug(card: Card): boolean {
  const labels = labelsOf(card);
  if (labels.includes("bug") || labels.includes("kind:bug")) return true;
  return /^\s*(?:\[?bug\]?:?|fix(?:es|ed)?\b)/i.test(card.title ?? "");
}

function asks(title: string): string[] {
  return title.split(/\s+(?:and|&|\+|plus|also)\s+|;\s*|,\s*(?:and\s+)?/i)
    .map((part) => part.trim())
    .filter((part) => ASK_VERBS.has(part.split(" ")[0]!.toLowerCase().replace(/:+$/, "")));
}

export function lintCard(card: Card, cfg: LintConfig = {}): Problem[] {
  const vague = new RegExp("\\b(?:" + VAGUE.concat((cfg.extra_vague_words ?? []).map(escapeRegExp)).join("|") + ")", "i");
  const problems: Problem[] = [];
  const add = (code: string, detail: string) => problems.push({ code, detail });

  const body = card.body ?? "";
  const items = criteria(body);
  if (items === null) add("no-criteria", "no checklist and no 'Acceptance criteria' section");
  else if (!items.length) add("empty-criteria", "the acceptance criteria section is empty");
  for (const item of items ?? []) {
    const hit = vague.exec(item) ?? (NUMBER.test(item) ? null : UNMEASURED.exec(item));
    if (hit) add("vague", `'${hit[0].trim()}' in: ${item}`);
    else if (!OBSERVABLE.test(item)) add("not-observable", `no visible or measurable outcome in: ${item}`);
  }
  if (isBug(card) && !REPRO.test(body)) add("no-repro", "bug with no steps to reproduce");
  const many = asks(card.title ?? "");
  if (many.length > 1) add("multiple-asks", `title asks for ${many.join(" / ")}; split into one card each`);
  const limit = Math.trunc(Number(cfg.max_criteria ?? 8));
  if (items && items.length > limit) add("too-big", `${items.length} criteria (lint.max_criteria is ${limit}); split the card`);
  return problems;
}

// --- reading the board -------------------------------------------------------

function loadConfig(): Config {
  try {
    return readConfig();
  } catch (e) {
    throw new Fatal(`cannot read config ${configPath()}: ${(e as Error).message}`);
  }
}

function runJson(cmd: string[]): unknown {
  const what = cmd.slice(0, 3).join(" ");
  let out: string;
  try {
    out = execFileSync(cmd[0]!, cmd.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const stderr = (e as { stderr?: string }).stderr;
    throw new Fatal(typeof stderr === "string" && stderr.trim() ? `${what} failed: ${stderr.trim()}` : `${what}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(out || "null");
  } catch (e) {
    throw new Fatal(`${what}: ${(e as Error).message}`);
  }
}

function issue(number: number, repo: string): Card {
  const data = runJson(["gh", "issue", "view", String(number), "--repo", repo, "--json", "number,title,body,labels"]);
  if (!isRecord(data)) throw new Fatal(`gh returned no issue for #${number}`);
  return data as Card;
}

function boardCards(columns: string[], repo: string): Card[] {
  const cards: Card[] = [];
  for (const col of columns) {
    const items = runJson(["bash", join(import.meta.dirname, "board.sh"), "items", col]);
    for (const item of Array.isArray(items) ? (items as Array<{ number: number; status?: string }>) : []) {
      cards.push({ ...issue(item.number, repo), column: item.status || col });
    }
  }
  return cards;
}

type Result = { number: number | null; title: string | null; column: string | null; problems: Problem[] };

function render(results: Result[]): string {
  if (!results.length) return "no cards to lint";
  const out: string[] = [];
  for (const r of results) {
    out.push(`${r.problems.length ? "FLAG" : "ok  "} #${String(r.number).padEnd(5)} ${head(r.title ?? "", 60)}`);
    for (const p of r.problems) out.push(`       ${p.code.padEnd(15)} ${p.detail}`);
  }
  out.push(`${results.filter((r) => r.problems.length).length} of ${results.length} card(s) need tightening`);
  return out.join("\n");
}

function run(argv: string[]): number {
  let opt;
  try {
    opt = parseArgs({
      args: argv,
      options: {
        backlog: { type: "boolean" }, issue: { type: "string", multiple: true },
        cards: { type: "string" }, json: { type: "boolean" },
      },
    }).values;
  } catch (e) {
    throw new Fatal((e as Error).message);
  }
  const numbers = (opt.issue ?? []).map((n) => {
    if (!/^\d+$/.test(n)) throw new Fatal(`--issue must be a number (got ${JSON.stringify(n)})`);
    return Number(n);
  });

  let cfg: Config = {};
  let cards: unknown;
  if (opt.cards) {
    try {
      cards = JSON.parse(readFileSync(opt.cards, "utf8"));
    } catch (e) {
      throw new Fatal(`cannot read ${opt.cards}: ${(e as Error).message}`);
    }
    if (process.env.FACTORY_CONFIG) cfg = loadConfig();
  } else {
    cfg = loadConfig();
    const repo = typeof cfg.repo === "string" ? cfg.repo : "";
    if (!repo) throw new Fatal("config has no repo");
    const lint = (isRecord(cfg.lint) ? cfg.lint : {}) as LintConfig;
    if (numbers.length) {
      cards = numbers.map((n) => issue(n, repo));
    } else {
      const columns = [...(lint.columns?.length ? lint.columns : ["ready"])];
      if (opt.backlog && !columns.includes("backlog")) columns.push("backlog");
      cards = boardCards(columns, repo);
    }
  }
  if (!Array.isArray(cards)) throw new Fatal("cards must be a JSON array");

  const lintCfg = (isRecord(cfg.lint) ? cfg.lint : {}) as LintConfig;
  const results: Result[] = (cards as Card[]).map((c) => ({
    number: c.number ?? null, title: c.title ?? null, column: c.column ?? null, problems: lintCard(c, lintCfg),
  }));
  console.log(opt.json ? JSON.stringify(results, null, 2) : render(results));
  return results.some((r) => r.problems.length) ? 1 : 0;
}

export function main(argv: string[]): number {
  try {
    return run(argv);
  } catch (e) {
    if (!(e instanceof Fatal)) throw e;
    console.error(`lint-cards: ${e.message}`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
