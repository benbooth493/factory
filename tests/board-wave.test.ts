// Tests for workflows/board-wave.js: lane chaining and the result summary. Run: npm test
// The script runs here with stubbed workflow hooks (agent, parallel, log), so no model is called.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ROOT } from "./helpers.ts";

const BODY = readFileSync(join(ROOT, "workflows", "board-wave.js"), "utf8").replace(/^export const meta/m, "const meta");

type Card = { number: number; title: string; lane: string; grade: string; models: Record<string, string> };
type Call = { label: string; phase: string; model: string | null; claimFirst: boolean; prompt: string };
type Result = { number: number; lanes: string; outcome: string; released: boolean };

const card = (number: number, lane: string, models: Record<string, string> = {}): Card => ({ number, title: `card ${number}`, lane, grade: "medium", models });

/** Run a wave. Each stubbed agent() answers from outcomes["<lane>:#<n>"], a list used in order. */
async function wave(args: unknown, outcomes: Record<string, string[]> = {}): Promise<{ cards: Result[]; calls: Call[] }> {
  const calls: Call[] = [];
  const agent = async (prompt: string, opts: { label: string; phase: string; model?: string }) => {
    calls.push({ label: opts.label, phase: opts.phase, model: opts.model ?? null, claimFirst: prompt.includes("Claim it first"), prompt });
    const outcome = (outcomes[opts.label] ?? []).shift();
    if (outcome === undefined) return null;
    const [lane, n] = opts.label.split(":");
    return { result: `RESULT: ${lane} ${n} ${outcome}`, outcome, released: true };
  };
  const parallel = async (thunks: Array<() => Promise<unknown>>) => Promise.all(thunks.map((t) => t().catch(() => null)));
  const body = new Function("agent", "parallel", "log", "args", `return (async () => {\n${BODY}\n})()`);
  const out = await body(agent, parallel, () => {}, args);
  return { cards: out.cards, calls };
}

const run = (cards: Card[], outcomes: Record<string, string[]>) => wave({ repo: "o/r", pluginRoot: "/plugin", cards }, outcomes);

test("a Ready card runs all three lanes", async () => {
  const r = await run([card(1, "build")], { "build:#1": ["qa"], "qa:#1": ["review"], "review:#1": ["done"] });
  assert.deepEqual(r.calls.map((c) => c.label), ["build:#1", "qa:#1", "review:#1"]);
  assert.deepEqual(r.calls.map((c) => c.phase), ["Build", "QA", "Review"]);
  assert.deepEqual(r.calls.map((c) => c.claimFirst), [false, true, true], "only lanes after the first claim the card themselves");
  assert.equal(r.cards[0]!.lanes, "build:qa → qa:review → review:done");
  assert.equal(r.cards[0]!.outcome, "done");
});

test("a later lane releases before it claims", async () => {
  // Build may leave factory:wip behind; QA must not depend on its release.
  const r = await run([card(8, "build")], { "build:#8": ["qa"], "qa:#8": ["build"] });
  const [build, qa] = r.calls.map((c) => c.prompt) as [string, string];
  assert.ok(qa.includes("board.sh release 8`, then `/plugin/scripts/board.sh claim 8`"));
  assert.ok(!build.includes("board.sh claim 8"));
  for (const prompt of [build, qa]) assert.ok(prompt.includes("your last command is `/plugin/scripts/board.sh release 8`"), "every lane ends by releasing");
});

test("a bounce ends the chain", async () => {
  const r = await run([card(2, "build")], { "build:#2": ["qa"], "qa:#2": ["build"] });
  assert.deepEqual(r.calls.map((c) => c.label), ["build:#2", "qa:#2"]);
  assert.equal(r.cards[0]!.outcome, "build");
});

test("a card can enter at Review, and wait", async () => {
  const r = await run([card(3, "review")], { "review:#3": ["waiting"] });
  assert.deepEqual(r.calls.map((c) => c.label), ["review:#3"]);
  assert.equal(r.cards[0]!.outcome, "waiting");
});

test("a lane that returns nothing is failed, not released", async () => {
  const r = await run([card(4, "qa")], {});
  assert.deepEqual([r.cards[0]!.outcome, r.cards[0]!.released], ["failed", false]);
});

test("models: inherit means none, a name is passed on", async () => {
  const r = await run([card(5, "build", { build: "inherit", qa: "sonnet" })], { "build:#5": ["qa"], "qa:#5": ["blocked"] });
  assert.deepEqual(r.calls.map((c) => c.model), [null, "sonnet"]);
});

test("cards run independently", async () => {
  const r = await run([card(6, "build"), card(7, "qa")], { "build:#6": ["blocked"], "qa:#7": ["review"], "review:#7": ["done"] });
  assert.deepEqual(Object.fromEntries(r.cards.map((c) => [c.number, c.outcome])), { 6: "blocked", 7: "done" });
});

test("args as a JSON string are accepted", async () => {
  const r = await wave(JSON.stringify({ repo: "o/r", pluginRoot: "/plugin", cards: [card(9, "review")] }), { "review:#9": ["done"] });
  assert.equal(r.cards[0]!.outcome, "done");
});

test("missing args are refused", async () => {
  await assert.rejects(wave({ cards: [] }), /needs args/);
});
