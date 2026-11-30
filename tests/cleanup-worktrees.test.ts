// Tests for hooks/cleanup-worktrees.ts: real git worktrees, fake gh. Run: npm test

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { ROOT, tempDir } from "./helpers.ts";

const HOOK = join(ROOT, "hooks", "cleanup-worktrees.ts");
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, ...IDENTITY } }).trim();
}

/** A factory repo with a fake gh whose PR answers come from states.json. */
function repo(t: TestContext) {
  const tmp = tempDir(t);
  const root = join(tmp, "repo");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-qm", "base");
  mkdirSync(join(root, ".claude"));
  writeFileSync(join(root, ".claude", "factory.json"), JSON.stringify({ repo: "acme/app" }));
  // fake gh: the PR state for the branch, then the PR's commits: the branch's
  // own tip, or the shas listed after the state ("MERGED <sha>...")
  const states = join(tmp, "states.json");
  const gh = join(tmp, "gh");
  writeFileSync(gh, [
    "#!/bin/sh",
    `echo "$*" >> '${tmp}/gh.log'`,
    "branch=$3",
    `state=$(jq -r --arg b "$branch" '.[$b] // ""' '${states}')`,
    `[ -n "$state" ] || { echo 'no pull requests found' >&2; exit 1; }`,
    "set -- $state",
    'echo "$1"',
    `if [ $# -gt 1 ]; then shift; printf '%s\\n' "$@"; else git -C '${root}' rev-parse "$branch"; fi`,
    "",
  ].join("\n"));
  chmodSync(gh, 0o755);
  const setStates = (value: Record<string, string>) => writeFileSync(states, JSON.stringify(value));
  setStates({});
  const env: NodeJS.ProcessEnv = { ...process.env, ...IDENTITY, FACTORY_GH: gh };
  delete env.CLAUDE_PROJECT_DIR;
  return {
    tmp, root, setStates, env,
    worktree(n: number, commit = true): string {
      const path = join(root, ".claude", "worktrees", `issue-${n}`);
      git(root, "worktree", "add", "-q", "-b", `factory/${n}`, path);
      if (commit) {
        writeFileSync(join(path, `f${n}.txt`), `${n}\n`);
        git(path, "add", ".");
        git(path, "commit", "-qm", `work ${n}`);
      }
      return path;
    },
    hook(payload: Record<string, unknown>, cwd = root) {
      return spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd, ...payload }), encoding: "utf8", env });
    },
    branches: () => git(root, "branch", "--format=%(refname:short)").split(/\s+/),
    log: () => readFileSync(join(root, ".claude", "factory", "cleanup.log"), "utf8"),
    ghLog: () => (existsSync(join(tmp, "gh.log")) ? readFileSync(join(tmp, "gh.log"), "utf8") : ""),
  };
}

const START = { hook_event_name: "SessionStart" };
const merge = (command: string) => ({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command } });

test("merged: worktree removed and branch deleted, with a recovery note", (t) => {
  const r = repo(t);
  const path = r.worktree(1);
  const tip = git(path, "rev-parse", "HEAD");
  r.setStates({ "factory/1": "MERGED" });
  const out = r.hook(START);
  assert.equal(out.status, 0, out.stderr);
  assert.ok(!existsSync(path));
  assert.ok(!r.branches().includes("factory/1"));
  assert.ok(r.log().includes(`MERGED\tfactory/1\t${tip}`));
  assert.match(r.log(), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\tMERGED/m);
  assert.ok(out.stdout.includes("removed finished worktrees"));
  git(r.root, "branch", "factory/1", tip); // the note is enough to bring it back
});

test("closed: worktree removed, branch kept", (t) => {
  const r = repo(t);
  const path = r.worktree(2);
  r.setStates({ "factory/2": "CLOSED" });
  r.hook(START);
  assert.ok(!existsSync(path));
  assert.ok(r.branches().includes("factory/2"));
  assert.ok(r.log().includes("CLOSED\tfactory/2"));
});

test("an old PR under a reused branch name: left alone", (t) => {
  // A reopened card gets its old branch name back, and gh finds the old,
  // merged PR by that name. The new worktree is not that PR's work.
  const r = repo(t);
  const fresh = r.worktree(12, false), working = r.worktree(13);
  const oldHead = "0".repeat(40);
  r.setStates({ "factory/12": `MERGED ${oldHead}`, "factory/13": `CLOSED ${oldHead}` });
  const out = r.hook(merge("gh pr merge 9 --squash"));
  assert.equal(out.status, 0, out.stderr);
  assert.ok(existsSync(fresh));
  assert.ok(existsSync(working));
  assert.ok(r.branches().includes("factory/12"));
  assert.equal(out.stdout, "");
});

test("a merged PR that holds the worktree's commit and more: removed", (t) => {
  // The gate pushed a base merge on top: the PR has the worktree's commit and more.
  const r = repo(t);
  const path = r.worktree(14);
  r.setStates({ "factory/14": `MERGED ${git(path, "rev-parse", "HEAD")} ${"1".repeat(40)}` });
  r.hook(START);
  assert.ok(!existsSync(path));
});

test("open PR and no PR: left alone", (t) => {
  const r = repo(t);
  const open = r.worktree(3), none = r.worktree(4);
  r.setStates({ "factory/3": "OPEN" });
  r.hook(START);
  assert.ok(existsSync(open));
  assert.ok(existsSync(none));
  assert.ok(!existsSync(join(r.root, ".claude", "factory", "cleanup.log")));
});

test("uncommitted work: kept", (t) => {
  const r = repo(t);
  const path = r.worktree(5);
  writeFileSync(join(path, "wip.txt"), "unsaved\n");
  r.setStates({ "factory/5": "MERGED" });
  r.hook(START);
  assert.ok(existsSync(join(path, "wip.txt")));
});

test("locked, detached and outside worktrees: kept", (t) => {
  const r = repo(t);
  const locked = r.worktree(6);
  git(r.root, "worktree", "lock", locked);
  const outside = join(r.tmp, "elsewhere");
  git(r.root, "worktree", "add", "-q", "-b", "factory/7", outside);
  const detached = r.worktree(15);
  git(detached, "checkout", "-q", "--detach");
  r.setStates({ "factory/6": "MERGED", "factory/7": "MERGED", "factory/15": "MERGED" });
  r.hook(START);
  assert.ok(existsSync(locked));
  assert.ok(existsSync(outside));
  assert.ok(existsSync(detached));
});

test("the worktree it runs in: kept", (t) => {
  const r = repo(t);
  const path = r.worktree(8);
  r.setStates({ "factory/8": "MERGED" });
  r.hook(START, path);
  assert.ok(existsSync(path));
});

test("PostToolUse: only after a command that merges", (t) => {
  const r = repo(t);
  const path = r.worktree(9);
  r.setStates({ "factory/9": "MERGED" });
  r.hook(merge("gh pr list"));
  assert.ok(existsSync(path));
  assert.equal(r.ghLog(), "", "no gh calls for unrelated commands");
  r.hook({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { command: "gh pr merge 1" } });
  assert.ok(existsSync(path));
  r.hook(merge("bash ${CLAUDE_PLUGIN_ROOT}/scripts/merge-gate.sh 12 abc"));
  assert.ok(!existsSync(path));
});

test("the PR is looked up in the configured repo", (t) => {
  const r = repo(t);
  r.worktree(16);
  r.hook(START);
  assert.ok(r.ghLog().includes("pr view factory/16 --repo acme/app --json state,commits"));
});

test("not a factory repo: nothing happens", (t) => {
  const r = repo(t);
  rmSync(join(r.root, ".claude", "factory.json"));
  const path = r.worktree(10);
  r.setStates({ "factory/10": "MERGED" });
  r.hook(START);
  assert.ok(existsSync(path));
});

test("never fails the call it follows", (t) => {
  const r = repo(t);
  assert.equal(spawnSync(process.execPath, [HOOK], { input: "garbage", encoding: "utf8" }).status, 0);
  assert.equal(spawnSync(process.execPath, [HOOK], { input: "[1]", encoding: "utf8" }).status, 0);
  assert.equal(r.hook(START, r.tmp).status, 0); // not a git repo
});

test("--dry-run prints the plan and changes nothing", (t) => {
  const r = repo(t);
  const path = r.worktree(11);
  r.setStates({ "factory/11": "MERGED" });
  const out = spawnSync(process.execPath, [HOOK, "--dry-run"], { cwd: r.root, encoding: "utf8", env: r.env });
  assert.ok(out.stdout.includes("would remove"));
  assert.ok(existsSync(path));
  r.setStates({});
  const none = spawnSync(process.execPath, [HOOK, "--dry-run"], { cwd: r.root, encoding: "utf8", env: r.env });
  assert.equal(none.stdout, "nothing to clean up\n");
});
