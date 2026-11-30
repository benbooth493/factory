// Tests for scripts/readme-sync.ts. Run: npm test

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { script, tempDir } from "./helpers.ts";

const README = "# pack\n\nIntro.\n\n<!-- skills:start -->\nold table\n<!-- skills:end -->\n\n## After\n";

/** A plugin repo with a stale README and two skills. */
function repo(t: TestContext) {
  const root = tempDir(t);
  const skill = (name: string, front: string) => {
    mkdirSync(join(root, "skills", name), { recursive: true });
    writeFileSync(join(root, "skills", name, "SKILL.md"), `---\n${front}\n---\n\n# ${name}\n`);
  };
  writeFileSync(join(root, "README.md"), README);
  skill("board", "name: board\ndescription: Factory orchestrator. Drains a board.");
  skill("build", "name: build\ndescription: Factory Build lane. Turns a card into a PR.");
  mkdirSync(join(root, ".claude-plugin"));
  writeFileSync(join(root, ".claude-plugin", "plugin.json"), '{"name": "pack"}');
  const node = (args: string[], stdin?: string) => spawnSync(process.execPath, [script("readme-sync.ts"), ...args], { encoding: "utf8", input: stdin });
  return {
    root, skill,
    cli: (...args: string[]) => node(["--root", root, ...args]),
    hook: (path: string) => node(["--hook"], JSON.stringify({ tool_name: "Edit", cwd: root, tool_input: { file_path: path } })),
    readme: () => readFileSync(join(root, "README.md"), "utf8"),
    families: (value: unknown) => writeFileSync(join(root, "skills", "families.json"), JSON.stringify(value)),
  };
}

test("--check detects a stale table and writes nothing", (t) => {
  const r = repo(t);
  const out = r.cli("--check");
  assert.equal(out.status, 1);
  assert.ok(out.stderr.includes("stale"));
  assert.equal(r.readme(), README);
});

test("rewrites between the markers only", (t) => {
  const r = repo(t);
  assert.equal(r.cli().status, 0);
  const text = r.readme();
  assert.ok(text.startsWith("# pack\n\nIntro.\n\n<!-- skills:start -->\n"));
  assert.ok(text.endsWith("<!-- skills:end -->\n\n## After\n"));
  assert.ok(!text.includes("old table"));
  assert.ok(text.includes("| [`board`](skills/board/SKILL.md) | Factory orchestrator. |"));
  assert.equal(r.cli("--check").status, 0);
});

test("running it twice changes nothing more", (t) => {
  const r = repo(t);
  r.cli();
  const first = r.readme();
  r.cli();
  assert.equal(r.readme(), first);
});

test("families group the skills and can give a brief", (t) => {
  const r = repo(t);
  r.families({ you_type: { title: "You type", skills: { board: "Works the board." } }, board_runs: { title: "The board runs", skills: { build: "" } } });
  r.skill("stray", "name: stray\ndescription: Not in any family.");
  r.cli();
  const text = r.readme();
  assert.ok(text.indexOf("**You type**") < text.indexOf("**The board runs**"));
  for (const want of ["| Works the board. |", "| Factory Build lane. |", "**Other**", "skills/stray/SKILL.md"]) assert.ok(text.includes(want), want);
});

test("families as a list of groups", (t) => {
  const r = repo(t);
  r.families({ groups: [{ id: "lanes", title: "The board runs", skills: { build: "" } }, { id: "you", title: "You type", skills: { board: "Works it." } }], hidden: ["x"] });
  assert.equal(r.cli().status, 0);
  const text = r.readme();
  assert.ok(text.indexOf("**The board runs**") < text.indexOf("**You type**"));
  assert.ok(!text.includes("**Other**"));
});

test("a folded description, and pipes in it", (t) => {
  const r = repo(t);
  r.skill("qa", "name: qa\ndescription: >-\n  Proves a | b criteria.\n  More.");
  r.cli();
  assert.ok(r.readme().includes("| Proves a \\| b criteria. |"));
});

test("missing markers exit 2", (t) => {
  const r = repo(t);
  writeFileSync(join(r.root, "README.md"), "# no markers\n");
  assert.equal(r.cli().status, 2);
});

test("a skill with no description exits 2", (t) => {
  const r = repo(t);
  r.skill("bad", "name: bad");
  const out = r.cli();
  assert.equal(out.status, 2);
  assert.ok(out.stderr.includes("skills/bad/SKILL.md has no description"));
});

test("hook: syncs when a skill is edited", (t) => {
  const r = repo(t);
  assert.equal(r.hook(join(r.root, "skills", "build", "SKILL.md")).status, 0);
  assert.ok(r.readme().includes("skills/build/SKILL.md"));
});

test("hook: a relative path", (t) => {
  const r = repo(t);
  r.hook("skills/board/SKILL.md");
  assert.ok(!r.readme().includes("old table"));
});

test("hook: ignores other files", (t) => {
  const r = repo(t);
  assert.equal(r.hook(join(r.root, "README.md")).status, 0);
  assert.equal(r.hook(join(r.root, "notes", "SKILL.md")).status, 0);
  assert.equal(r.readme(), README);
});

test("hook: leaves repos that are not plugins alone", (t) => {
  const r = repo(t);
  rmSync(join(r.root, ".claude-plugin", "plugin.json"));
  r.hook(join(r.root, "skills", "build", "SKILL.md"));
  assert.equal(r.readme(), README);
});

test("hook: never fails the edit it follows", () => {
  assert.equal(spawnSync(process.execPath, [script("readme-sync.ts"), "--hook"], { encoding: "utf8", input: "not json" }).status, 0);
});

test("this repo's README table is current", () => {
  const out = spawnSync(process.execPath, [script("readme-sync.ts"), "--check"], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
});
