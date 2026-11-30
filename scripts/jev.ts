#!/usr/bin/env node
/**
 * jev.ts — fast, cheap typed decisions for factory, via TypeSafe's Jev on Vercel AI Gateway.
 *
 * Jev answers questions you define (yes/no, ordered score, choice) about a
 * piece of state, with a probability for each answer. factory uses it at four
 * decision points, each of which is `off`, `shadow` or `live` in config:
 *
 *   collect_triage  Sentry/PostHog candidate: actionable, noise, or expected?
 *                   live: drop near-certain noise before a Claude verifier runs.
 *   card_lint       Ready card: checkable acceptance criteria? how hard?
 *                   live: its difficulty grades the card ahead of intake
 *                   (scripts/route.ts maps the grade to a model).
 *   risk_veto       PR about to merge: does it touch sensitive areas?
 *                   live: hold the merge for a human. It can only ever block.
 *   bounce_reason   QA/Review failure: what kind of failure is it?
 *                   live: label the bounce so Build starts in the right place.
 *
 * In shadow mode Jev's decision is logged but nothing acts on it. The skills
 * record what Claude decided at the same point, and `report` shows how often
 * the two agree, so you can switch a point to live on evidence.
 *
 * Commands:
 *   jev.ts check                                 read-only connectivity test
 *   jev.ts decide <point> <state-file|-> --id ID JSON decision (never fails the caller)
 *   jev.ts gate <pr>                             risk_veto for a PR; exit 4 = hold (live only)
 *   jev.ts record <point> <id> <claude-label>    log Claude's decision for comparison
 *   jev.ts report                                agreement and spend per point
 *
 * Exit codes: 0 ok, 1 no config, 2 bad usage or `check` could not connect,
 * 4 `gate` holds the merge.
 *
 * Key: AI_GATEWAY_API_KEY from the environment or the repo's .env.
 * Local: point jev.base_url at a systemone-compatible server (e.g. `jev-style serve`
 * on http://127.0.0.1:8765); no key is needed or sent.
 * Log: .claude/factory/jev-log.jsonl (keep it out of git).
 * Any failure (no key, network, budget reached) returns available=false and
 * factory carries on exactly as it would without Jev.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { Fail, loadConfig } from "./collect.ts";
import { type Config, repoRoot, secret } from "./lib/config.ts";
import { pyRound, pyStr } from "./lib/py.ts";
import { head, isRecord, jsonOrText, len, readInput } from "./lib/text.ts";

const DEFAULT_BASE = "https://ai-gateway.vercel.sh/typesafe";
const DEFAULT_MODEL = "typesafe-ai/jev";
export const MAX_STATE_CHARS = 90_000; // Jev takes 32k tokens of state; stay well under
const EXIT_HOLD = 4;
export const POINTS = ["collect_triage", "card_lint", "risk_veto", "bounce_reason"] as const;
export type Point = (typeof POINTS)[number];

const DEFAULT_THRESHOLDS = {
  noise: 0.9,     // collect_triage: P(noise) needed to drop a candidate
  criteria: 0.5,  // card_lint: P(has checkable criteria) to pass
  sensitive: 0.5, // risk_veto: P(sensitive) that holds a merge
};

// --- the questions ------------------------------------------------------------
// Answer sets are part of the contract: changing them invalidates shadow data.

type Question =
  | { type: "noul"; instructions: string }
  | { type: "score"; instructions: string; criteria: string[] }
  | { type: "choice"; instructions: string; criteria: Record<string, string> };

export const QUESTIONS: Record<Point, Record<string, Question>> = {
  collect_triage: {
    signal: {
      type: "choice",
      instructions: "This is a production error or user-behaviour signal from a web app. What is it most likely to be?",
      criteria: {
        actionable: "A defect in the app's own code or UX that engineers should fix",
        noise: "Caused by bots, crawlers, browser extensions, ad blockers, third-party "
          + "scripts, network blips or a test environment, not the app's code",
        expected: "Deliberate behaviour working as designed, such as validation errors, "
          + "rate limits, auth redirects or cancelled requests",
      },
    },
    severity: {
      type: "score",
      instructions: "How badly does this affect users of the app?",
      criteria: [
        "Cosmetic or invisible to users",
        "Annoying, but users can carry on",
        "Blocks a feature for some users",
        "Breaks a core flow such as sign-up, checkout or data loss",
      ],
    },
  },
  card_lint: {
    criteria: {
      type: "noul",
      instructions: "Does this ticket contain acceptance criteria that a developer could check objectively, by running code or a test?",
    },
    difficulty: {
      type: "score",
      instructions: "How much engineering work does this ticket need?",
      criteria: [
        "A small, local change in one or two files with an obvious approach",
        "A moderate change across several files or one unfamiliar area",
        "A large or risky change: cross-cutting design, data migration, concurrency, security or an unclear approach",
      ],
    },
  },
  risk_veto: {
    sensitive: {
      type: "noul",
      instructions: "Does this code change touch authentication, authorisation, payments, "
        + "secrets handling, database schema or data migrations, deletion of "
        + "user data, or cloud infrastructure permissions and networking?",
    },
  },
  bounce_reason: {
    reason: {
      type: "choice",
      instructions: "A reviewer sent this code change back. What is the main reason?",
      criteria: {
        missing_test: "Behaviour is not covered, or tests do not assert the requirement",
        logic_bug: "The code does the wrong thing or fails in a case it should handle",
        criteria_misread: "The change solves a different problem than the ticket asked",
        scope_creep: "The change includes work the ticket did not ask for",
        environment: "Flaky tests, CI or environment problems unrelated to the code",
      },
    },
  },
};

// The gateway's answers and our own log lines are read field by field with defaults.
// biome-ignore lint/suspicious/noExplicitAny: third-party JSON
type Dict = Record<string, any>;

// --- config, log, budget -----------------------------------------------------

type Mode = "off" | "shadow" | "live";
type Settings = {
  enabled: unknown; base_url: string; model: string; monthly_budget_usd: number; max_state_chars: number;
  points: Record<Point, Mode>; thresholds: typeof DEFAULT_THRESHOLDS;
};

export function settings(cfg: Config): Settings {
  const s: Dict = { ...(isRecord(cfg.jev) ? cfg.jev : {}) };
  const points: Dict = s.points || {};
  return {
    enabled: s.enabled ?? false,
    base_url: s.base_url ?? DEFAULT_BASE,
    model: s.model ?? DEFAULT_MODEL,
    monthly_budget_usd: s.monthly_budget_usd ?? 5.0,
    max_state_chars: s.max_state_chars ?? MAX_STATE_CHARS, // lower it for a local model with a smaller context
    points: Object.fromEntries(POINTS.map((p) => [p, p in points ? points[p] : "shadow"])) as Record<Point, Mode>,
    thresholds: { ...DEFAULT_THRESHOLDS, ...(s.thresholds || {}) },
  };
}

function logPath(): string {
  return process.env.FACTORY_JEV_LOG || join(repoRoot(), ".claude", "factory", "jev-log.jsonl");
}

/** "2026-10-27T12:00:00+00:00": now in UTC, to the second. */
const nowIso = (): string => new Date().toISOString().replace(/\.\d+Z$/, "+00:00");

export function appendLog(entry: Dict): void {
  const path = logPath();
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify({ ts: nowIso(), ...entry })}\n`);
}

/** Every entry in the log; [] when there is none. A line that is not JSON is skipped. */
export function readLog(): Dict[] {
  let text: string;
  try {
    text = readFileSync(logPath(), "utf8");
  } catch {
    return [];
  }
  const entries: Dict[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry: unknown = JSON.parse(line);
      if (isRecord(entry)) entries.push(entry);
    } catch {
      // a half-written line must not stop a decision
    }
  }
  return entries;
}

/** A number as Python's float() reads it, or null: "0.25" and 0.5 count, "" and "abc" don't. */
function float(value: unknown): number | null {
  if (typeof value === "boolean") return Number(value);
  if (typeof value !== "number" && typeof value !== "string") return null;
  const n = typeof value === "number" ? value : value.trim() === "" ? NaN : Number(value);
  return Number.isNaN(n) ? null : n;
}

export function spentThisMonth(entries: Dict[]): number {
  const month = new Date().toISOString().slice(0, 7);
  let total = 0;
  for (const e of entries) {
    if (e.kind === "jev" && pyStr(e.ts ?? "").startsWith(month)) total += float(e.cost || 0) ?? 0;
  }
  return total;
}

// --- transport -----------------------------------------------------------------

export class JevError extends Error {}

async function httpPost(url: string, key: string, body: unknown, timeout = 20): Promise<Dict> {
  const fake = process.env.FACTORY_JEV_FAKE_RESPONSE;
  if (fake) return JSON.parse(readFileSync(fake, "utf8")); // test hook: replay a canned gateway response
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`, "Content-Type": "application/json",
        "User-Agent": "factory-jev/0.3 (+https://github.com/benbooth493/factory)",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout * 1000),
    });
  } catch (e) {
    const cause = (e as { cause?: Error }).cause;
    throw new JevError(`cannot reach ${url}: ${cause?.message || (e as Error).message}`);
  }
  const text = await res.text().catch(() => "");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    if (res.ok) throw new JevError(`cannot reach ${url}: the reply was not JSON`);
  }
  if (!res.ok) throw new JevError(head(`HTTP ${res.status}: ${isRecord(data) && typeof data.message === "string" ? data.message : ""}`, 300));
  return data as Dict;
}

/** The gateway call, swappable so tests can replay canned answers. */
export const io = { http: httpPost, print: (text: string): void => { process.stdout.write(text); } };

async function ask(s: Settings, state: unknown, questions: Record<string, Question>): Promise<Dict> {
  // A base_url other than the gateway is a local systemone-compatible server
  // (e.g. `jev-style serve`): it needs no key, and must never be sent the gateway's.
  const base = s.base_url.replace(/\/+$/, "");
  const key = base !== DEFAULT_BASE ? "local" : secret("AI_GATEWAY_API_KEY");
  if (!key) throw new JevError("AI_GATEWAY_API_KEY is not set (environment or .env)");
  const limit = Math.trunc(Number(s.max_state_chars));
  const sent = typeof state === "string" && len(state) > limit ? `${head(state, limit)}\n[truncated]` : state;
  const resp = await io.http(`${base}/v1/systemone`, key, { model: s.model, state: sent, questions });
  if (!isRecord(resp) || !("answers" in resp)) throw new JevError(`unexpected response: ${head(JSON.stringify(resp) ?? "", 200)}`);
  return resp;
}

function costOf(resp: Dict): number {
  return float(resp.provider_metadata?.gateway?.cost || 0) ?? 0;
}

// --- turning answers into factory decisions ---------------------------------

const prob = (answer: Dict, option: string): number => float(answer.probabilities?.[option] ?? 0) ?? 0;

/** Map a 0..top probability-weighted score onto easy/medium/hard. */
export function tier(score: number, top: number): "easy" | "medium" | "hard" {
  const frac = top ? score / top : 0;
  return frac < 1 / 3 ? "easy" : frac < 2 / 3 ? "medium" : "hard";
}

/** Returns [label comparable with Claude's, extra fields]. */
function interpret(point: Point, answers: Dict, s: Settings): [string, Dict] {
  const th = s.thresholds;
  if (point === "collect_triage") {
    const sig: Dict = answers.signal ?? {}, sev: Dict = answers.severity ?? {};
    const pNoise = prob(sig, "noise") + prob(sig, "expected");
    return [pNoise >= th.noise ? "noise" : "keep",
      { p_noise: pyRound(pNoise, 3), choice: sig.choice ?? null, severity: sev.score ?? null, confidence: sig.confidence ?? null }];
  }
  if (point === "card_lint") {
    const p = float(answers.criteria?.noul ?? 0) ?? 0;
    return [p >= th.criteria ? "pass" : "fail", { p_criteria: pyRound(p, 3), difficulty: tier(float(answers.difficulty?.score || 0) ?? 0, 2) }];
  }
  if (point === "risk_veto") {
    const p = float(answers.sensitive?.noul ?? 0) ?? 0;
    return [p >= th.sensitive ? "hold" : "ok", { p_sensitive: pyRound(p, 3) }];
  }
  const ans: Dict = answers.reason ?? {};
  return [pyStr(ans.choice || "unknown"), { confidence: ans.confidence ?? null }];
}

export async function decide(cfg: Config, point: Point, state: unknown, id: string): Promise<Dict> {
  const s = settings(cfg);
  const mode: Mode = s.enabled ? s.points[point] : "off";
  const base = { point, id, mode };
  if (mode === "off") return { ...base, available: false, reason: "disabled" };
  const spent = spentThisMonth(readLog());
  if (spent >= Number(s.monthly_budget_usd)) return { ...base, available: false, reason: `monthly budget reached ($${spent.toFixed(4)})` };
  let resp: Dict;
  try {
    resp = await ask(s, state, QUESTIONS[point]);
  } catch (e) {
    if (!(e instanceof JevError)) throw e;
    return { ...base, available: false, reason: e.message };
  }
  const [label, extra] = interpret(point, resp.answers, s);
  const cost = costOf(resp);
  appendLog({ kind: "jev", point, id, mode, label, cost, answers: resp.answers, ...extra });
  return { ...base, available: true, label, act: mode === "live", cost, ...extra, answers: resp.answers };
}

// --- shadow comparison -------------------------------------------------------

/** "95%": a share as Python's f"{rate:.0%}" prints it. */
function percent(rate: number): string {
  return `${pyRound(rate * 100, 0)}%`; // Python multiplies first, then rounds
}

function advice(point: Point, n: number, agree: number, confusion: Record<string, number>): string {
  if (n < 30) return `keep in shadow: ${n}/30 comparisons so far`;
  const rate = agree / n;
  // The costly mistakes differ per point: dropping real bugs, waving through risky merges.
  const costly = { collect_triage: "jev=noise claude=keep", risk_veto: "jev=ok claude=hold", card_lint: "jev=pass claude=fail", bounce_reason: null }[point];
  if (costly && (confusion[costly] ?? 0) > 0) return `keep in shadow: ${confusion[costly]} costly disagreement(s) (${costly})`;
  if (rate >= 0.9) return `ready for live (${percent(rate)} agreement over ${n})`;
  return `keep in shadow (${percent(rate)} agreement over ${n}); consider tuning thresholds`;
}

export function report(entries: Dict[]): Dict {
  const jev = new Map<string, Dict>();
  const claude = new Map<string, unknown>();
  const key = (e: Dict) => JSON.stringify([e.point ?? null, pyStr(e.id)]);
  for (const e of entries) {
    if (e.kind === "jev") jev.set(key(e), e);
    else if (e.kind === "claude") claude.set(key(e), e.label ?? null);
  }
  const points: Dict = {};
  for (const point of POINTS) {
    const mine = [...jev].filter(([, e]) => e.point === point);
    const pairs = mine.filter(([k]) => claude.has(k)).map(([k, e]): [unknown, unknown] => [e.label ?? null, claude.get(k)]);
    const agree = pairs.filter(([a, b]) => a === b).length;
    const confusion: Record<string, number> = {};
    for (const [a, b] of pairs) {
      const cell = `jev=${pyStr(a)} claude=${pyStr(b)}`;
      confusion[cell] = (confusion[cell] ?? 0) + 1;
    }
    const n = pairs.length;
    points[point] = {
      jev_decisions: mine.length, compared: n, agreement: n ? pyRound(agree / n, 3) : null, confusion, advice: advice(point, n, agree, confusion),
    };
  }
  return { spent_this_month_usd: pyRound(spentThisMonth(entries), 6), points };
}

// --- PR risk gate ------------------------------------------------------------

function prState(repo: string, pr: string): string {
  const view = spawnSync("gh", ["pr", "view", pr, "--repo", repo, "--json", "title,body,files"], { encoding: "utf8" });
  const diff = spawnSync("gh", ["pr", "diff", pr, "--repo", repo], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (view.status !== 0) throw new JevError(`gh pr view failed: ${head((view.stderr ?? view.error?.message ?? "").trim(), 200)}`);
  let meta: Dict;
  try {
    meta = JSON.parse(view.stdout);
  } catch (e) {
    throw new JevError((e as Error).message);
  }
  const files = ((meta.files || []) as Dict[]).map((f) => f.path).join(", ");
  return `PR title: ${pyStr(meta.title)}\n\nDescription:\n${meta.body || ""}\n\nFiles changed: ${files}\n\nDiff:\n${diff.stdout ?? ""}`;
}

async function gate(cfg: Config, pr: string): Promise<number> {
  let state: string;
  try {
    state = prState(String(cfg.repo), pr);
  } catch (e) {
    if (!(e instanceof JevError)) throw e;
    io.print(`${JSON.stringify({ point: "risk_veto", available: false, reason: e.message })}\n`);
    return 0;
  }
  const { answers: _answers, ...result } = await decide(cfg, "risk_veto", state, `pr-${pr}`);
  io.print(`${JSON.stringify(result)}\n`);
  return result.available && result.act && result.label === "hold" ? EXIT_HOLD : 0;
}

// --- CLI ---------------------------------------------------------------------

class Usage extends Error {}

function point(name: string | undefined): Point {
  if (!name || !(POINTS as readonly string[]).includes(name)) throw new Usage(`point must be one of ${POINTS.join(", ")}`);
  return name as Point;
}

async function run(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { id: { type: "string" } } });
  } catch (e) {
    throw new Usage((e as Error).message);
  }
  const [cmd, ...rest] = parsed.positionals;
  const want = (n: number, usage: string) => { if (rest.length !== n) throw new Usage(`usage: jev.ts ${usage}`); };
  if (!["check", "decide", "gate", "record", "report"].includes(cmd ?? "")) {
    throw new Usage(`unknown command: ${cmd ?? "(none)"} (check, decide, gate, record, report)`);
  }
  if (cmd === "check") want(0, "check");
  if (cmd === "report") want(0, "report");
  if (cmd === "gate") want(1, "gate <pr>");
  if (cmd === "record") want(3, "record <point> <id> <claude-label>");
  if (cmd === "decide") {
    want(2, "decide <point> <state-file|-> --id ID");
    if (parsed.values.id === undefined) throw new Usage("decide needs --id ID (issue number, fingerprint, pr-N)");
  }
  if (cmd === "decide" || cmd === "record") point(rest[0]);
  const cfg = loadConfig();

  if (cmd === "check") {
    const s = settings(cfg);
    try {
      const resp = await ask(s, "factory connectivity check", { ok: { type: "noul", instructions: "Is this a connectivity check?" } });
      io.print(`${JSON.stringify({ status: "ok", model: resp.model ?? null, cost: costOf(resp), enabled: s.enabled, points: s.points })}\n`);
      return 0;
    } catch (e) {
      if (!(e instanceof JevError)) throw e;
      io.print(`${JSON.stringify({ status: "unavailable", error: e.message })}\n`);
      return 2;
    }
  }
  if (cmd === "decide") {
    const { answers: _answers, ...out } = await decide(cfg, point(rest[0]), jsonOrText(readInput(rest[1]!)), parsed.values.id!);
    io.print(`${JSON.stringify(out)}\n`);
    return 0;
  }
  if (cmd === "gate") return gate(cfg, rest[0]!);
  if (cmd === "record") {
    appendLog({ kind: "claude", point: point(rest[0]), id: rest[1], label: rest[2] });
    return 0;
  }
  io.print(`${JSON.stringify(report(readLog()), null, 2)}\n`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  try {
    return await run(argv);
  } catch (e) {
    if (e instanceof Usage) {
      console.error(`jev: ${e.message}`);
      return 2;
    }
    if (e instanceof Fail) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
