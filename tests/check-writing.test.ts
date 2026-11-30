// Tests for scripts/check-writing.ts and docs/writing-standard.md. Run: npm test

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BANNED, check, type Kind } from "../scripts/check-writing.ts";
import { FIXTURES, ROOT, fixture, run } from "./helpers.ts";

const FIX = join(FIXTURES, "writing");
const STANDARD = readFileSync(join(ROOT, "docs", "writing-standard.md"), "utf8");
const BLOCKS = [...STANDARD.matchAll(/```\n(.*?)```/gs)].map((m) => m[1]!);

const messages = (kind: Kind, text: string, title?: string) => check(kind, text, title).map(([, m]) => m);
const cli = (args: string[], stdin?: string) => run("check-writing.ts", args, { stdin });

test("commit: the good fixture passes", () => {
  assert.deepEqual(messages("commit", fixture("writing", "commit_good.txt")), []);
});

test("commit: the bad fixture reports each rule with its line", () => {
  const text = check("commit", fixture("writing", "commit_bad.txt")).map(([n, m]) => `${n}: ${m}`).join("\n");
  for (const want of [
    "1: subject is 76 chars", "1: subject ends with a period", '1: subject starts with "Added"',
    "2: leave a blank line after the subject", "2: body line is", '1: banned phrase "comprehensive"',
    '2: banned phrase "this commit aims to"', '2: banned phrase "in order to"',
  ]) assert.ok(text.includes(want), want);
  assert.ok(!text.includes('"aims to"')); // covered by the longer phrase
});

test("commit: the subject is imperative", () => {
  for (const ok of ["Fix the size check", "Add retries to fetch", "fix(upload): reject big files", "Embed screenshots in the PR",
    "Bring back the old flag", "Docs: explain gate exit codes", "Need a lock around claims"]) {
    assert.deepEqual(messages("commit", ok), [], ok);
  }
  for (const bad of ["Fixed the size check", "Adding retries", "Updates the readme", "feat: added a thing"]) {
    assert.ok(messages("commit", bad).some((m) => m.includes("imperative")), bad);
  }
});

test("commit: subject length boundary, counted in characters", () => {
  assert.deepEqual(messages("commit", "Fix " + "x".repeat(68)), []);
  assert.ok(messages("commit", "Fix " + "x".repeat(69)).includes("subject is 73 chars; keep it to 72"));
  assert.deepEqual(messages("commit", "Fix " + "🎉".repeat(68)), [], "an emoji is one character");
});

test("commit: git comments and trailing blanks are ignored", () => {
  assert.deepEqual(messages("commit", "# Please enter the commit message\nFix it\n\n# On branch main\n\n\n"), []);
});

test("commit: empty", () => {
  assert.deepEqual(messages("commit", "\n# only comments\n"), ["commit message is empty"]);
});

test("commit: long URLs and code are not wrapped", () => {
  const body = "Fix it\n\nSee https://example.com/" + "a".repeat(90) + "\n\n    " + "x ".repeat(50) + "\n";
  assert.deepEqual(messages("commit", body), []);
});

test("pr: the good fixture passes", () => {
  assert.deepEqual(messages("pr", fixture("writing", "pr_good.md"), "Reject uploads over 10 MB"), []);
});

test("pr: the bad fixture", () => {
  const out = messages("pr", fixture("writing", "pr_bad.md"), "Fixed uploads.");
  for (const want of ['missing "Closes #N" (or "Refs #N" for partial work)', 'missing section "## Why"',
    'missing section "## What changed"', 'acceptance criteria need at least one "- [ ]" item',
    'banned phrase "this pr aims to"', "subject ends with a period"]) assert.ok(out.includes(want), want);
  assert.ok(out.some((m) => m.includes("imperative")));
});

test("pr: Refs and cross-repo Closes are accepted", () => {
  const body = fixture("writing", "pr_good.md");
  for (const line of ["Refs #790", "Closes acme/app#790", "fixes #1"]) {
    assert.deepEqual(messages("pr", body.replace("Closes #790", line)), [], line);
  }
});

test("pr: Closes inside code does not count", () => {
  const body = fixture("writing", "pr_good.md").replace("Closes #790", "`Closes #790`");
  assert.ok(messages("pr", body).includes('missing "Closes #N" (or "Refs #N" for partial work)'));
});

test("card: the good fixture passes", () => {
  assert.deepEqual(messages("card", fixture("writing", "card_good.md"), "Upload spinner never stops over 10 MB"), []);
});

test("card: the bad fixture", () => {
  const out = check("card", fixture("writing", "card_bad.md"), "#12 " + "x".repeat(80) + ".");
  const msgs = out.map(([, m]) => m);
  assert.ok(msgs.includes('missing section "## Problem"'));
  assert.ok(msgs.includes('missing section "## Acceptance criteria"'));
  assert.ok(out.some(([n, m]) => n === 2 && m === 'banned phrase "leverage"'));
  assert.ok(!msgs.includes('banned phrase "in order to"')); // inside a code fence
  assert.ok(msgs.some((m) => m.startsWith("title is 85 chars")));
  assert.ok(msgs.includes("title ends with a period"));
  assert.ok(msgs.includes("title starts with an issue number; drop it"));
});

test("card: collect's heading is accepted", () => {
  assert.deepEqual(messages("card", fixture("writing", "card_good.md").replace("## Problem", "## What is happening")), []);
});

test("comment: the lane hand-off shapes in the standard pass", () => {
  const handoffs = BLOCKS.filter((b) => /^(🔨|🧪|✅)/u.test(b));
  assert.equal(handoffs.length, 3);
  for (const b of handoffs) assert.deepEqual(messages("comment", b), [], b);
});

test("comment: banned and empty", () => {
  assert.deepEqual(messages("comment", "  \n"), ["comment is empty"]);
  assert.deepEqual(messages("comment", "I have successfully run QA"), ['banned phrase "successfully"']);
});

// The doc and the checker must agree.

test("standard: the banned list matches the doc", () => {
  const section = STANDARD.split("Banned phrases")[1]!.split("##")[0]!;
  assert.deepEqual([...section.matchAll(/`([^`]+)`/g)].map((m) => m[1]), BANNED);
});

test("standard: the doc's own examples pass", () => {
  assert.deepEqual(messages("commit", BLOCKS.find((b) => b.startsWith("Reject uploads"))!), []);
  assert.deepEqual(messages("pr", BLOCKS.find((b) => b.startsWith("Closes #790"))!), []);
});

test("standard: mentions humanizer and the sections", () => {
  for (const want of ["`humanizer`", "## Why", "## What changed", "## Acceptance criteria", "## Problem"]) {
    assert.ok(STANDARD.includes(want), want);
  }
});

test("cli: exit codes and output", () => {
  const good = cli(["commit", join(FIX, "commit_good.txt")]);
  assert.deepEqual([good.code, good.stdout], [0, ""]);
  const badPath = join(FIX, "commit_bad.txt");
  const bad = cli(["commit", badPath]);
  assert.equal(bad.code, 1);
  assert.ok(bad.stdout.includes(`${badPath}:1: subject ends with a period`));
});

test("cli: stdin and --title", () => {
  let r = cli(["pr", "-", "--title", "Added stuff."], fixture("writing", "pr_good.md"));
  assert.equal(r.code, 1);
  assert.ok(r.stdout.includes("title: subject ends with a period"));
  r = cli(["card", "-"], "no sections\n");
  assert.ok(r.stdout.includes('<stdin>: missing section "## Problem"'));
});

test("cli: usage errors exit 2", () => {
  assert.equal(cli(["commit", "/nonexistent/file"]).code, 2);
  assert.equal(cli(["commit", "-", "--title", "x"], "Fix it\n").code, 2);
  assert.equal(cli(["essay", "-"], "").code, 2);
});
