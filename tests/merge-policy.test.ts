// Tests for scripts/merge-policy.ts: which PRs a robot may merge. Run: npm test
// The gate's own tests (tests/test_merge_gate.sh) cover it end to end.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { evaluate } from "../scripts/merge-policy.ts";
import { run, tempDir } from "./helpers.ts";

const file = (path: string, additions = 1, deletions = 0) => ({ path, additions, deletions });
const view = (...files: Array<ReturnType<typeof file>>) => ({ files, changedFiles: files.length, additions: 0, deletions: 0 });
const holds = (cfg: object, v: object = view(file("b.txt")), labels: string[] = []) => evaluate(cfg, v, labels).holds;

test("no policy: nothing holds", () => assert.deepEqual(holds({}), []));

test("auto: false holds everything", () => {
  assert.deepEqual(holds({ merge_policy: { auto: false } }), ["merge_policy.auto is false: every merge needs a human"]);
});

test("auto by kind: a map, with a default", () => {
  const cfg = { merge_policy: { auto: { feature: false, bug: true } } };
  assert.deepEqual(holds(cfg, undefined, ["kind:feature"]), ["kind feature is not allowed to auto-merge (merge_policy.auto)"]);
  assert.deepEqual(holds(cfg, undefined, ["Kind:Bug"]), [], "labels match without regard to case");
  assert.deepEqual(holds(cfg), [], "no kind falls to the default, which is to allow");
  assert.deepEqual(holds({ merge_policy: { auto: { default: false } } }), ["kind (no kind) is not allowed to auto-merge (merge_policy.auto)"]);
});

test("auto by kind: a list names the kinds that may merge", () => {
  const cfg = { merge_policy: { auto: ["bug"] } };
  assert.deepEqual(holds(cfg, undefined, ["kind:bug"]), []);
  assert.equal(holds(cfg, undefined, ["kind:refactor"]).length, 1);
  assert.equal(holds(cfg).length, 1, "no kind at all is held under a list");
});

test("labels: required, and blocking", () => {
  assert.deepEqual(holds({ merge_policy: { require_labels: ["approved-by-owner"] } }), ["missing required label approved-by-owner"]);
  assert.deepEqual(holds({ merge_policy: { require_labels: ["approved-by-owner"] } }, undefined, ["Approved-By-Owner"]), []);
  assert.deepEqual(holds({}, undefined, ["do-not-merge"]), ["carries blocking label do-not-merge"], "blocked by default");
  assert.deepEqual(holds({ merge_policy: { block_labels: [] } }, undefined, ["do-not-merge"]), [], "an empty list blocks nothing");
});

test("size: files and lines, leaving out lockfiles and migrations", () => {
  assert.deepEqual(holds({ merge_policy: { max_files: 2 } }, view(file("a"), file("b"), file("c"))), ["3 files changed, over merge_policy.max_files 2"]);
  assert.deepEqual(holds({ merge_policy: { max_lines: 100 } }, view(file("src/x.ts", 90, 20))), ["110 lines changed, over merge_policy.max_lines 100"]);
  assert.deepEqual(holds({ merge_policy: { max_lines: 100 } }, view(file("src/x.ts", 10), file("package-lock.json", 5000), file("web/yarn.lock", 900))), []);
});

test("migrations: held unless allowed, and need a command", () => {
  const v = view(file("b.txt"), file("supabase/migrations/001_add.sql", 3));
  assert.deepEqual(evaluate({}, v, []).migrations, ["supabase/migrations/001_add.sql"]);
  assert.deepEqual(holds({}, v), ["adds migrations (supabase/migrations/001_add.sql) and migrations.allowed is not true"]);
  assert.deepEqual(holds({ migrations: { allowed: true } }, v), ["adds migrations (supabase/migrations/001_add.sql) but migrations.command is not set"]);
  assert.deepEqual(holds({ migrations: { allowed: true, command: "make migrate" } }, v), []);
  assert.deepEqual(evaluate({}, view(file("docs/migrations.md")), []).migrations, [], "a file about migrations is not one");
});

test("globs: ** spans directories, * and ? stay in one segment", () => {
  const found = (detect: string[], path: string) => evaluate({ migrations: { detect } }, view(file(path)), []).migrations.length === 1;
  assert.ok(found(["**/migrations/**"], "app/db/migrations/x/1.sql"));
  assert.ok(found(["migrations/**"], "migrations/1.sql"));
  assert.ok(!found(["migrations/*"], "migrations/x/1.sql"));
  assert.ok(found(["db/?.sql"], "db/1.sql"));
  assert.ok(!found(["db/?.sql"], "db/12.sql"));
  assert.ok(found(["d.e+f(g)/*"], "d.e+f(g)/h.sql"), "other characters match as written");
  assert.ok(!found(["d.e"], "dxe"));
});

test("a file list GitHub cut short holds the merge", () => {
  assert.deepEqual(holds({}, { files: [file("a")], changedFiles: 400 }), ["GitHub listed 1 of 400 changed files; cannot check them all"]);
});

test("cli: prints hold and migration lines, tab separated", (t) => {
  const cfg = join(tempDir(t), "factory.json");
  writeFileSync(cfg, JSON.stringify({ merge_policy: { auto: false } }));
  const env = { FACTORY_PR_VIEW: JSON.stringify(view(file("db/migrate/1.rb"))), FACTORY_PR_LABELS: "[]" };
  const r = run("merge-policy.ts", [cfg], { env });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.stdout.split("\n").filter(Boolean), [
    "hold\tmerge_policy.auto is false: every merge needs a human",
    "hold\tadds migrations (db/migrate/1.rb) and migrations.allowed is not true",
    "migration\tdb/migrate/1.rb",
  ]);
  assert.notEqual(run("merge-policy.ts", [cfg], { env: { ...env, FACTORY_PR_VIEW: "not json" } }).code, 0, "unreadable input is an error, so the gate holds");
});
