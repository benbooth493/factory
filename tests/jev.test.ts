// Offline tests for scripts/jev.ts: canned AI Gateway responses, no network. Run: npm test

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import * as jev from "../scripts/jev.ts";
import { FIXTURES, run, tempDir } from "./helpers.ts";

// biome-ignore lint/suspicious/noExplicitAny: answers and log entries are loose JSON
type Json = any;

const cfg = (points: Record<string, string> = {}) => ({ repo: "acme/app", jev: { enabled: true, points } });

const response = (answers: Json, cost: Json = "0.00001") => ({
  model: "typesafe-ai/jev", answers, usage: { input_tokens: 300, output_tokens: 20 }, provider_metadata: { gateway: { cost } },
});

type Call = { url: string; key: string; body: Json };

/** A temp log, a test key, and a gateway that replays `answers` (or fails with `error`). */
function setup(t: TestContext, answers?: Json, error?: string): { calls: Call[]; dir: string } {
  const dir = tempDir(t);
  const old = { log: process.env.FACTORY_JEV_LOG, key: process.env.AI_GATEWAY_API_KEY, http: jev.io.http };
  process.env.FACTORY_JEV_LOG = join(dir, "log.jsonl");
  process.env.AI_GATEWAY_API_KEY = "vck_test";
  const calls: Call[] = [];
  jev.io.http = async (url, key, body) => {
    calls.push({ url, key, body });
    if (error) throw new jev.JevError(error);
    return response(answers);
  };
  t.after(() => {
    jev.io.http = old.http;
    for (const [name, value] of [["FACTORY_JEV_LOG", old.log], ["AI_GATEWAY_API_KEY", old.key]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  return { calls, dir };
}

const SAFE = { sensitive: { type: "noul", noul: 0.1 } };

// --- the request

test("request: matches the gateway contract", async (t) => {
  const gw = setup(t, SAFE);
  await jev.decide(cfg(), "risk_veto", "diff text", "pr-1");
  const { url, key, body } = gw.calls[0]!;
  assert.equal(url, "https://ai-gateway.vercel.sh/typesafe/v1/systemone");
  assert.equal(key, "vck_test");
  assert.deepEqual([body.model, body.state, body.questions.sensitive.type], ["typesafe-ai/jev", "diff text", "noul"]);
});

test("request: the question definitions are valid", () => {
  for (const [point, questions] of Object.entries(jev.QUESTIONS)) {
    for (const [id, q] of Object.entries(questions)) {
      assert.ok(["noul", "score", "choice"].includes(q.type), `${point}.${id}`);
      assert.ok(q.instructions);
      if (q.type === "score") assert.ok(Array.isArray(q.criteria) && q.criteria.length >= 2 && q.criteria.length <= 10);
      if (q.type === "choice") assert.ok(Object.keys(q.criteria).length >= 2 && Object.keys(q.criteria).length <= 255);
    }
  }
});

test("request: a long state is truncated", async (t) => {
  const gw = setup(t, SAFE);
  await jev.decide(cfg(), "risk_veto", "x".repeat(200_000), "pr-2");
  assert.ok(gw.calls[0]!.body.state.length <= jev.MAX_STATE_CHARS + 20);
});

test("request: a local server needs no key and never gets the gateway key", async (t) => {
  const local = { repo: "acme/app", jev: { enabled: true, max_state_chars: 100, base_url: "http://127.0.0.1:8765/" } };
  const gw = setup(t, SAFE);
  for (const key of ["vck_test", undefined]) {
    if (key === undefined) delete process.env.AI_GATEWAY_API_KEY;
    const out = await jev.decide(local, "risk_veto", "x".repeat(500), "pr-3");
    const call = gw.calls.at(-1)!;
    assert.equal(out.available, true);
    assert.equal(call.url, "http://127.0.0.1:8765/v1/systemone");
    assert.equal(call.key, "local");
    assert.ok(call.body.state.length <= 120);
  }
});

// --- reading the answers

test("interpret: collect_triage drops near-certain noise", async (t) => {
  setup(t, {
    signal: { type: "choice", choice: "noise", confidence: 0.9, probabilities: { actionable: 0.03, noise: 0.94, expected: 0.03 } },
    severity: { type: "score", score: 0.4 },
  });
  const out = await jev.decide(cfg({ collect_triage: "live" }), "collect_triage", { title: "x" }, "sentry:1");
  assert.deepEqual([out.label, out.act, out.p_noise], ["noise", true, 0.97]);
});

test("interpret: an uncertain collect_triage keeps the candidate", async (t) => {
  setup(t, { signal: { type: "choice", choice: "noise", probabilities: { actionable: 0.3, noise: 0.6, expected: 0.1 } }, severity: { type: "score", score: 2.1 } });
  const out = await jev.decide(cfg({ collect_triage: "live" }), "collect_triage", { title: "x" }, "sentry:2");
  assert.equal(out.label, "keep", "70% noise is not enough to skip a verifier");
});

test("interpret: card_lint grades the card, and names no model", async (t) => {
  setup(t, { criteria: { type: "noul", noul: 0.88 }, difficulty: { type: "score", score: 1.8 } });
  const out = await jev.decide(cfg(), "card_lint", "## Acceptance criteria\n- [ ] x", "12");
  assert.deepEqual([out.label, out.difficulty], ["pass", "hard"]);
  assert.ok(!("model" in out), "route.ts owns grade -> model");
});

test("interpret: tiers", () => {
  assert.deepEqual([jev.tier(0.2, 2), jev.tier(1.0, 2), jev.tier(1.5, 2)], ["easy", "medium", "hard"]);
});

test("interpret: bounce_reason", async (t) => {
  setup(t, { reason: { type: "choice", choice: "missing_test", confidence: 0.7 } });
  assert.equal((await jev.decide(cfg(), "bounce_reason", "QA FAIL: no test for empty cart", "12")).label, "missing_test");
});

test("interpret: shadow never acts", async (t) => {
  setup(t, { sensitive: { type: "noul", noul: 0.99 } });
  const out = await jev.decide(cfg(), "risk_veto", "diff", "pr-3");
  assert.deepEqual([out.mode, out.label, out.act], ["shadow", "hold", false]);
});

// --- failing open

test("fail open: disabled", async (t) => {
  setup(t);
  assert.equal((await jev.decide({ jev: { enabled: false } }, "risk_veto", "d", "pr-1")).available, false);
});

test("fail open: a point switched off", async (t) => {
  setup(t);
  assert.equal((await jev.decide(cfg({ risk_veto: "off" }), "risk_veto", "d", "pr-1")).reason, "disabled");
});

test("fail open: no key", async (t) => {
  setup(t);
  delete process.env.AI_GATEWAY_API_KEY;
  const cwd = process.cwd();
  process.chdir(tempDir(t)); // no .env here
  t.after(() => process.chdir(cwd));
  const out = await jev.decide(cfg(), "risk_veto", "d", "pr-1");
  assert.equal(out.available, false);
  assert.ok(out.reason.includes("AI_GATEWAY_API_KEY"));
});

test("fail open: a gateway error", async (t) => {
  setup(t, undefined, "HTTP 402: insufficient credit");
  const out = await jev.decide(cfg(), "risk_veto", "d", "pr-1");
  assert.equal(out.available, false);
  assert.ok(out.reason.includes("402"));
});

test("fail open: the monthly budget", async (t) => {
  const gw = setup(t, SAFE);
  jev.appendLog({ kind: "jev", point: "risk_veto", id: "old", cost: 5.0 });
  const out = await jev.decide(cfg(), "risk_veto", "d", "pr-1");
  assert.equal(out.available, false);
  assert.ok(out.reason.includes("budget"));
  assert.deepEqual(gw.calls, [], "no call once the budget is spent");
});

// --- the log and the report

test("log: a decision is written as one JSON line, and read back", async (t) => {
  setup(t, { sensitive: { type: "noul", noul: 0.93 } });
  await jev.decide(cfg({ risk_veto: "live" }), "risk_veto", "diff", "pr-7");
  const [entry] = jev.readLog();
  assert.match(entry!.ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
  assert.deepEqual([entry!.kind, entry!.point, entry!.id, entry!.mode, entry!.label, entry!.p_sensitive], ["jev", "risk_veto", "pr-7", "live", "hold", 0.93]);
});

test("log: lines the Python version wrote still read, and a broken line is skipped", (t) => {
  const { dir } = setup(t);
  writeFileSync(join(dir, "log.jsonl"), '{"ts": "2026-10-27T12:00:00+00:00", "kind": "jev", "point": "risk_veto", "id": "pr-1", "label": "ok", "cost": 0.0000172}\n'
    + '{"ts": "2026-10-2\n\n{"kind": "claude", "point": "risk_veto", "id": "pr-1", "label": "ok"}\n');
  assert.deepEqual(jev.readLog().map((e) => e.kind), ["jev", "claude"]);
});

test("report: agreement and advice", (t) => {
  setup(t);
  for (let i = 0; i < 40; i++) {
    jev.appendLog({ kind: "jev", point: "bounce_reason", id: String(i), label: "logic_bug", cost: 0.00001 });
    jev.appendLog({ kind: "claude", point: "bounce_reason", id: String(i), label: i < 38 ? "logic_bug" : "missing_test" });
  }
  const r = jev.report(jev.readLog()).points.bounce_reason;
  assert.deepEqual([r.compared, r.agreement], [40, 0.95]);
  assert.equal(r.advice, "ready for live (95% agreement over 40)");
});

test("report: a costly disagreement blocks live", (t) => {
  setup(t);
  for (let i = 0; i < 40; i++) {
    jev.appendLog({ kind: "jev", point: "collect_triage", id: String(i), label: "keep" });
    jev.appendLog({ kind: "claude", point: "collect_triage", id: String(i), label: "keep" });
  }
  jev.appendLog({ kind: "jev", point: "collect_triage", id: "x", label: "noise" });
  jev.appendLog({ kind: "claude", point: "collect_triage", id: "x", label: "keep" });
  assert.ok(jev.report(jev.readLog()).points.collect_triage.advice.includes("costly"));
});

test("report: too few comparisons", () => {
  const r = jev.report([]).points.risk_veto;
  assert.equal(r.agreement, null);
  assert.ok(r.advice.includes("0/30"));
});

test("report: spend this month", (t) => {
  setup(t);
  jev.appendLog({ kind: "jev", point: "risk_veto", id: "1", cost: "0.25" });
  jev.appendLog({ kind: "jev", point: "risk_veto", id: "2", cost: 0.5 });
  jev.appendLog({ kind: "jev", point: "risk_veto", id: "3", cost: "not a number" });
  assert.equal(jev.spentThisMonth(jev.readLog()), 0.75);
  assert.equal(jev.spentThisMonth([{ kind: "jev", ts: "2020-01-01T00:00:00+00:00", cost: 9 }]), 0, "last year's spend does not count");
});

// --- the command line

function cli(t: TestContext, args: string[], extra: Record<string, string | undefined> = {}, config: unknown = cfg()) {
  const dir = tempDir(t);
  const file = join(dir, "factory.json");
  writeFileSync(file, JSON.stringify(config));
  const env = { FACTORY_CONFIG: file, FACTORY_JEV_LOG: join(dir, "log.jsonl"), AI_GATEWAY_API_KEY: "vck_test", FACTORY_JEV_FAKE_RESPONSE: undefined, ...extra };
  return { ...run("jev.ts", args, { env, stdin: "state" }), log: join(dir, "log.jsonl"), env };
}

test("cli: record, then report", (t) => {
  const first = cli(t, ["record", "risk_veto", "pr-9", "hold"]);
  assert.equal(first.code, 0);
  const report = run("jev.ts", ["report"], { env: first.env });
  assert.ok("risk_veto" in JSON.parse(report.stdout).points);
  assert.equal(JSON.parse(readFileSync(first.log, "utf8")).label, "hold");
});

test("cli: decide prints the decision without the raw answers", (t) => {
  const r = cli(t, ["decide", "risk_veto", "-", "--id", "pr-4"], { FACTORY_JEV_FAKE_RESPONSE: join(FIXTURES, "jev", "risk_sensitive.json") }, cfg({ risk_veto: "live" }));
  const out = JSON.parse(r.stdout);
  assert.deepEqual([r.code, out.label, out.act, out.cost, "answers" in out], [0, "hold", true, 0.0000172, false]);
});

test("cli: decide never fails the caller", (t) => {
  const r = cli(t, ["decide", "risk_veto", "-", "--id", "pr-4"], { AI_GATEWAY_API_KEY: "" }, { repo: "a/b", jev: { enabled: true, base_url: "https://ai-gateway.vercel.sh/typesafe" } });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).available, false);
});

test("cli: bad usage exits 2, no config exits 1", (t) => {
  assert.equal(cli(t, ["decide", "risk_veto", "-"]).code, 2);
  assert.equal(cli(t, ["decide", "nope", "-", "--id", "1"]).code, 2);
  assert.equal(cli(t, ["nonsense"]).code, 2);
  assert.equal(cli(t, ["report"], { FACTORY_CONFIG: join(tempDir(t), "absent.json") }).code, 1);
});
