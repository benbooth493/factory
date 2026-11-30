#!/usr/bin/env node
/**
 * route.ts — which model works a card: the one place grade → model is decided.
 *
 * A card is graded easy, medium or hard before a lane works it. The grade
 * comes from, in order:
 *
 *   1. the card itself: a `difficulty:<grade>` label, else a
 *      `Difficulty: <grade>` line in the body;
 *   2. Jev's card_lint answer, when that point is live and answered;
 *   3. the intake agent (prompt in skills/board/references/router.md), which
 *      also decides whether the card is clear enough to build.
 *
 * This script does the deterministic parts: reading a grade off a card,
 * reading the run flags, and mapping (host, tier, grade, lane) to a model.
 *
 * Commands:
 *   route.ts args [run args...]          JSON {host, tier, pin} for `run --low|--high --codex[=M]`
 *   route.ts card <card-file|-> [--jev F] JSON {grade, source}; grade null = use intake's grade
 *   route.ts model --lane L [--grade G] [--tier T] [--host H] [--pin M]
 *                                        print the lane model ("inherit" = session model)
 *   route.ts router [--tier T] [--host H] [--pin M]
 *                                        print the intake model ("none" = skip intake)
 *   route.ts verdict <reply-file|-> [--comment OUT]
 *                                        JSON {decision, grade} from the intake agent's reply;
 *                                        a held card's comment is written to OUT
 *   route.ts host                        print the host this shell runs in (claude|codex)
 *   add --config FILE to read another config (default: $FACTORY_CONFIG or .claude/factory.json)
 *
 * Model precedence for a lane, first match wins:
 *   --pin (from --codex=<model>) > codex.model (codex host) > models.<lane> (claude host)
 *   > routing.<host>.<tier>.<grade> > the built-in ladder below.
 * A missing or unknown grade takes the medium cell.
 *
 * Exit codes: 0 ok, 2 bad usage.
 */

import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Config, readConfigOrEmpty } from "./lib/config.ts";
import { isRecord, jsonOrText, readInput, splitLines } from "./lib/text.ts";

export const GRADES = ["easy", "medium", "hard"] as const;
export const TIERS = ["low", "default", "high"] as const;
export const HOSTS = ["claude", "codex"] as const;
export const LANES = ["build", "qa", "review"] as const;
export const INHERIT = "inherit"; // use the orchestrating session's own model
export const NO_ROUTER = "none";

export type Grade = (typeof GRADES)[number];
export type Tier = (typeof TIERS)[number];
export type Host = (typeof HOSTS)[number];
type Slot = Grade | "router";

// host -> tier -> slot -> model. Slots are the three grades plus "router".
const LADDERS: Record<Host, Record<Tier, Record<Slot, string>>> = {
  claude: {
    low: { router: "haiku", easy: "haiku", medium: "sonnet", hard: "opus" },
    default: { router: "fable", easy: "sonnet", medium: "opus", hard: INHERIT },
    high: { router: "fable", easy: "opus", medium: "opus", hard: "opus" },
  },
  codex: {
    low: { router: "gpt-6-luna", easy: "gpt-6-luna", medium: "gpt-6.1-sol", hard: "gpt-6.1-sol" },
    default: { router: "gpt-6-luna", easy: "gpt-6.1-sol", medium: "gpt-6.1-sol", hard: "gpt-6-astra" },
    high: { router: "gpt-6-luna", easy: "gpt-6-astra", medium: "gpt-6-astra", hard: "gpt-6-astra" },
  },
};

const ALIASES: Record<string, string> = { low: "easy", high: "hard", med: "medium" };
const LINE = /^[\s>*_-]*difficulty[\s*_]*:[\s*_]*([a-z]+)/gim;

/** A string setting at cfg.a.b.c, trimmed; undefined when missing or blank. */
function setting(cfg: Config, ...keys: string[]): string | undefined {
  let node: unknown = cfg;
  for (const key of keys) {
    if (!isRecord(node)) return undefined;
    node = node[key];
  }
  return typeof node === "string" && node.trim() ? node.trim() : undefined;
}

// --- grades ------------------------------------------------------------------

export function normGrade(value: unknown): Grade | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  const grade = ALIASES[v] ?? v;
  return (GRADES as readonly string[]).includes(grade) ? (grade as Grade) : null;
}

/** An explicit grade on the card: a difficulty:* label, else a Difficulty: line. */
export function cardGrade(input: unknown): Grade | null {
  const card = typeof input === "string" ? { body: input } : input;
  if (!isRecord(card)) return null;
  for (const label of Array.isArray(card.labels) ? card.labels : []) {
    const name: unknown = isRecord(label) ? label.name : label;
    if (typeof name === "string" && name.toLowerCase().startsWith("difficulty:")) {
      const grade = normGrade(name.slice(name.indexOf(":") + 1));
      if (grade) return grade;
    }
  }
  const body = typeof card.body === "string" ? card.body : "";
  for (const match of body.matchAll(LINE)) {
    const grade = normGrade(match[1]);
    if (grade) return grade;
  }
  return null;
}

/** Jev's card_lint difficulty, only when it is live and answered. */
export function jevGrade(decision: unknown): Grade | null {
  if (!isRecord(decision) || (decision.point ?? "card_lint") !== "card_lint") return null;
  if (!(decision.available && decision.act)) return null;
  return normGrade(decision.difficulty);
}

export type Resolved = { grade: Grade | null; source: "card" | "jev" | null };

export function resolve(card: unknown, jev: unknown = null): Resolved {
  const own = cardGrade(card);
  if (own) return { grade: own, source: "card" };
  const fromJev = jevGrade(jev);
  if (fromJev) return { grade: fromJev, source: "jev" };
  return { grade: null, source: null };
}

// The verdict line: a decision, then at most a grade. Spaces, underscores and
// any dash are accepted inside needs-info.
const DASH = "\\-\u2010-\u2015";
const VERDICT = new RegExp(`^(accept|needs[\\s_${DASH}]*info|reject)[\\s:*_\`${DASH}]*([a-z]+)?[\\s*_\`.]*$`);
const HEADERS = {
  "needs-info": "❓ intake: questions before this can be built",
  reject: "❓ intake: not building this",
};

export type Verdict = { decision: "accept" | "needs-info" | "reject"; grade: Grade | null; comment: string | null };

/**
 * Intake's reply -> decision, grade and the comment for a held card.
 *
 * The verdict is the last line that is only a decision (and a grade), so
 * closing fences or a sign-off after it don't hide it, and prose that
 * mentions a decision word doesn't count. Anything else is an accept with
 * no grade, and so is a hold with no text: a card is held only on a clear
 * needs-info or reject that gives a person something to answer.
 */
export function verdict(reply: unknown): Verdict {
  const lines = splitLines(String(reply));
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = VERDICT.exec(lines[i]!.replace(/^[\s>*_`#]+/, "").toLowerCase());
    if (!m || (m[2] && !normGrade(m[2]))) continue;
    const body = lines.slice(0, i).join("\n").trim();
    if (m[1] === "accept" || !body) return { decision: "accept", grade: normGrade(m[2]), comment: null };
    const decision = m[1] === "reject" ? "reject" : "needs-info";
    const tail = decision === "needs-info" ? "\n\nAnswer here, then move the card back to Ready." : "";
    return { decision, grade: null, comment: `${HEADERS[decision]}\n\n${body}${tail}\n` };
  }
  return { decision: "accept", grade: null, comment: null };
}

// --- models --------------------------------------------------------------------

function check(host: string, tier: string): asserts host is Host {
  if (!(HOSTS as readonly string[]).includes(host)) throw new RangeError(`unknown host: ${host}`);
  if (!(TIERS as readonly string[]).includes(tier)) throw new RangeError(`unknown tier: ${tier}`);
}

function ladderModel(cfg: Config, host: string, tier: string, slot: Slot): string {
  check(host, tier);
  return setting(cfg, "routing", host, tier, slot) ?? LADDERS[host][tier as Tier][slot];
}

function pinned(cfg: Config, host: string, pin?: string | null): string | undefined {
  if (pin && pin.trim()) return pin.trim();
  return host === "codex" ? setting(cfg, "codex", "model") : undefined;
}

export function laneModel(
  cfg: Config, lane: string, grade: string | null = null, tier = "default", host = "claude", pin: string | null = null,
): string {
  check(host, tier);
  const fixed = pinned(cfg, host, pin);
  if (fixed) return fixed;
  if (host === "claude") {
    const override = setting(cfg, "models", lane);
    if (override) return override;
  }
  return ladderModel(cfg, host, tier, normGrade(grade) ?? "medium");
}

export function routerModel(cfg: Config, tier = "default", host = "claude", pin: string | null = null): string {
  check(host, tier);
  if (pinned(cfg, host, pin)) return NO_ROUTER; // one model for every card; nothing to grade
  return ladderModel(cfg, host, tier, "router");
}

// --- host and run flags -------------------------------------------------------

type Env = Record<string, string | undefined>;

/** FACTORY_HOST wins; Codex sets CODEX_THREAD_ID/CODEX_SESSION_ID in its shells. */
export function detectHost(env: Env = process.env): Host {
  const forced = (env.FACTORY_HOST ?? "").trim().toLowerCase();
  if ((HOSTS as readonly string[]).includes(forced)) return forced as Host;
  return env.CODEX_THREAD_ID || env.CODEX_SESSION_ID ? "codex" : "claude";
}

export type RunArgs = { host: Host; tier: Tier; pin: string | null };

export function parseRunArgs(args: string[], env: Env = process.env): RunArgs {
  let host = detectHost(env);
  let tier: Tier = "default";
  let pin: string | null = null;
  for (const a of args) {
    if (a === "--low") tier = "low";
    else if (a === "--high") tier = "high";
    else if (a === "--codex") host = "codex";
    else if (a.startsWith("--codex=")) {
      host = "codex";
      pin = a.slice("--codex=".length).trim();
      if (!pin) throw new RangeError("--codex=<model> needs a model name");
    }
  }
  if (args.includes("--low") && args.includes("--high")) throw new RangeError("--low and --high are mutually exclusive");
  return { host, tier, pin };
}

// --- CLI -------------------------------------------------------------------------

class Usage extends Error {}

function oneOf(name: string, value: string | undefined, allowed: readonly string[]): void {
  if (value !== undefined && !allowed.includes(value)) {
    throw new Usage(`${name} must be one of ${allowed.join(", ")} (got ${JSON.stringify(value)})`);
  }
}

function run(argv: string[]): number {
  if (argv[0] === "args") { // free-form: the run command's own arguments
    console.log(JSON.stringify(parseRunArgs(argv.slice(1).filter((a) => a !== "--"))));
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string" }, lane: { type: "string" }, grade: { type: "string" },
        tier: { type: "string", default: "default" }, host: { type: "string" }, pin: { type: "string" },
        jev: { type: "string" }, comment: { type: "string" },
      },
    });
  } catch (e) {
    throw new Usage((e as Error).message);
  }
  const { values: opt, positionals } = parsed;
  const [cmd, file, ...extra] = positionals;
  if (extra.length) throw new Usage(`unexpected argument: ${extra[0]}`);

  if (cmd === "host") {
    console.log(detectHost());
    return 0;
  }
  if (cmd === "verdict") {
    if (!file) throw new Usage("verdict needs the intake agent's reply file, or -");
    let reply = "";
    try {
      reply = readInput(file);
    } catch {
      // the intake agent died: accept, as for any unreadable reply
    }
    const { comment, ...out } = verdict(reply);
    if (comment && !opt.comment) throw new Usage("a held card needs --comment <file>");
    if (comment && opt.comment) writeFileSync(opt.comment, comment);
    console.log(JSON.stringify(out));
    return 0;
  }
  if (cmd === "card") {
    if (!file) throw new Usage("card needs a card file, or -");
    const jev = opt.jev ? jsonOrText(readInput(opt.jev)) : null;
    console.log(JSON.stringify(resolve(jsonOrText(readInput(file)), jev)));
    return 0;
  }
  if (cmd !== "model" && cmd !== "router") {
    throw new Usage(`unknown command: ${cmd ?? "(none)"} (args, card, model, router, verdict, host)`);
  }
  oneOf("--tier", opt.tier, TIERS);
  oneOf("--host", opt.host, HOSTS);
  const cfg = readConfigOrEmpty(opt.config);
  const host = opt.host ?? detectHost();
  if (cmd === "router") {
    console.log(routerModel(cfg, opt.tier, host, opt.pin));
    return 0;
  }
  if (!opt.lane) throw new Usage("model needs --lane build|qa|review");
  oneOf("--lane", opt.lane, LANES);
  if (opt.grade && !normGrade(opt.grade)) throw new Usage(`unknown grade ${JSON.stringify(opt.grade)} (easy|medium|hard)`);
  console.log(laneModel(cfg, opt.lane, opt.grade, opt.tier, host, opt.pin));
  return 0;
}

export function main(argv: string[]): number {
  try {
    return run(argv);
  } catch (e) {
    if (e instanceof Usage || e instanceof RangeError) {
      console.error(`route: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
