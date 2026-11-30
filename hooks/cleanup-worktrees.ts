#!/usr/bin/env node
/**
 * cleanup-worktrees.ts — remove lane worktrees once their PR is merged or closed.
 *
 * Each card gets a worktree under .claude/worktrees/. Once its PR is merged or
 * closed, the worktree is dead weight, so this removes it:
 *
 *   - SessionStart: sweep every worktree under .claude/worktrees/
 *   - PostToolUse (Bash): the same, after a command that merges a PR
 *     (`gh pr merge …` or factory's merge-gate.sh)
 *   - by hand: `node hooks/cleanup-worktrees.ts --dry-run` prints the plan
 *
 * What it removes, and what it never touches:
 *   PR MERGED  worktree removed, local branch deleted (the work is on the base)
 *   PR CLOSED  worktree removed, local branch KEPT (the work isn't anywhere else)
 *   no PR, open PR, a PR that does not hold the worktree's commit (an old PR
 *   under a reused branch name), uncommitted changes, locked, detached, or
 *   the worktree this runs from: left alone
 *
 * Before removing anything it appends the branch tip to
 * .claude/factory/cleanup.log, so a branch can always be brought back:
 *   git branch <branch> <sha>
 *
 * Only runs in a repo with .claude/factory.json. A hook never fails the tool
 * call it follows: every error is swallowed and it exits 0.
 */

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { join, sep } from "node:path";
import { realpath } from "./common.ts";

const MERGE_WORDS = ["gh pr merge", "merge-gate.sh"];

type Worktree = { path?: string; sha?: string; branch?: string; locked?: true; detached?: true };
type Action = { path: string; sha: string; branch: string; state: "MERGED" | "CLOSED"; deleteBranch: boolean };

/** A command's trimmed stdout, or null when it fails or times out. */
function run(cmd: string, args: string[], opts: { cwd?: string; timeout: number; env?: NodeJS.ProcessEnv }): string | null {
  try {
    return execFileSync(cmd, args, { ...opts, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

const git = (cwd: string, ...args: string[]) => run("git", ["-C", cwd, ...args], { timeout: 30_000 });

/** The main checkout, even when called from inside a worktree. */
function mainRoot(cwd: string): string | null {
  const first = git(cwd, "worktree", "list", "--porcelain")?.split("\n")[0] ?? "";
  return first.startsWith("worktree ") ? realpath(first.slice("worktree ".length)) : null;
}

function worktrees(root: string): Worktree[] {
  const out: Worktree[] = [];
  let cur: Worktree = {};
  for (const line of [...(git(root, "worktree", "list", "--porcelain") ?? "").split("\n"), ""]) {
    if (!line) {
      if (Object.keys(cur).length) out.push(cur);
      cur = {};
      continue;
    }
    const cut = line.indexOf(" ");
    const key = cut === -1 ? line : line.slice(0, cut);
    const value = cut === -1 ? "" : line.slice(cut + 1);
    if (key === "worktree") cur.path = realpath(value);
    else if (key === "HEAD") cur.sha = value;
    else if (key === "branch") cur.branch = value.startsWith("refs/heads/") ? value.slice("refs/heads/".length) : value;
    else if (key === "locked" || key === "detached") cur[key] = true;
  }
  return out;
}

/**
 * State of the branch's PR, only if that PR holds the commit the worktree is on.
 *
 * gh finds a PR by branch name alone, and a reopened card gets its old
 * branch name back: without the commit check its new worktree would be
 * removed for the old, merged PR.
 */
function prState(root: string, repo: string | null, branch: string, sha: string): string | null {
  const args = ["pr", "view", branch, ...(repo ? ["--repo", repo] : []), "--json", "state,commits", "--jq", ".state, .commits[].oid"];
  const out = run(process.env.FACTORY_GH || "gh", args, {
    cwd: root, timeout: 20_000, env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_PAGER: "cat" },
  });
  const [state, ...commits] = (out ?? "").split(/\s+/).filter(Boolean);
  return state && commits.includes(sha) ? state.toUpperCase() : null;
}

function plan(root: string, here: string, repo: string | null): Action[] {
  const base = join(root, ".claude", "worktrees") + sep;
  const actions: Action[] = [];
  for (const wt of worktrees(root)) {
    const { path = "", branch, sha = "" } = wt;
    if (!path.startsWith(base) || wt.locked || wt.detached || !branch) continue;
    if (here === path || here.startsWith(path + sep)) continue;
    if (git(path, "status", "--porcelain") !== "") continue; // uncommitted work, or unreadable: never remove
    const state = prState(root, repo, branch, sha);
    if (state === "MERGED" || state === "CLOSED") actions.push({ path, sha, branch, state, deleteBranch: state === "MERGED" });
  }
  return actions;
}

/** Append each branch tip to the log, and make sure it is on disk before anything is removed. */
function record(root: string, actions: Action[]): void {
  const dir = join(root, ".claude", "factory");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "cleanup.log");
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  let text = existsSync(path) ? "" : "# factory worktree cleanup. Restore a branch with: git branch <branch> <sha>\n"
    + "# when\tPR state\tbranch\tsha\tworktree\tbranch deleted\n";
  for (const a of actions) text += `${now}\t${a.state}\t${a.branch}\t${a.sha}\t${a.path}\t${a.deleteBranch ? "yes" : "no"}\n`;
  const fd = openSync(path, "a");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function apply(root: string, actions: Action[]): string[] {
  const done: string[] = [];
  for (const a of actions) {
    if (git(root, "worktree", "remove", a.path) === null) continue;
    if (a.deleteBranch) git(root, "branch", "-D", a.branch);
    done.push(`${a.branch} (${a.state.toLowerCase()})`);
  }
  git(root, "worktree", "prune");
  return done;
}

function sweep(cwd: string, dryRun = false): string[] {
  const root = mainRoot(cwd);
  const config = root ? join(root, ".claude", "factory.json") : "";
  if (!root || !(statSync(config, { throwIfNoEntry: false })?.isFile() ?? false)) return [];
  let repo: string | null = null;
  try {
    const value: unknown = JSON.parse(readFileSync(config, "utf8")).repo;
    repo = typeof value === "string" && value ? value : null;
  } catch {
    // an unreadable config: gh works the repo out from the checkout
  }
  const actions = plan(root, realpath(cwd), repo);
  if (!actions.length) return [];
  if (dryRun) return actions.map((a) => `would remove ${a.path} (${a.branch} at ${a.sha}, PR ${a.state})`);
  record(root, actions); // the recovery note goes down before anything is removed
  return apply(root, actions);
}

function shouldRun(payload: Record<string, unknown>): boolean {
  const event = payload.hook_event_name;
  if (event === "SessionStart" || !event) return true;
  if (event === "PostToolUse" && payload.tool_name === "Bash") {
    const input = payload.tool_input;
    const command = typeof input === "object" && input !== null ? (input as Record<string, unknown>).command : "";
    return typeof command === "string" && MERGE_WORDS.some((w) => command.includes(w));
  }
  return false;
}

function main(argv: string[]): void {
  if (argv.includes("--dry-run")) {
    const lines = sweep(process.cwd(), true);
    for (const line of lines.length ? lines : ["nothing to clean up"]) console.log(line);
    return;
  }
  try {
    const payload: unknown = JSON.parse(readFileSync(0, "utf8"));
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
    const hook = payload as Record<string, unknown>;
    if (!shouldRun(hook)) return;
    const cwd = process.env.CLAUDE_PROJECT_DIR || (typeof hook.cwd === "string" && hook.cwd) || process.cwd();
    const removed = sweep(cwd);
    if (removed.length) {
      console.log(`factory: removed finished worktrees: ${removed.join(", ")} (tips saved in .claude/factory/cleanup.log)`);
    }
  } catch {
    // a hook never fails the call it follows
  }
}

if (import.meta.main) main(process.argv.slice(2));
