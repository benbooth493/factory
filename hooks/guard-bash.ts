#!/usr/bin/env node
/**
 * guard-bash.ts — PreToolUse guard for Bash commands.
 *
 * Blocks, in any part of a compound command:
 *   * git worktree add outside <project>/.claude/worktrees/
 *   * rm / find -delete / git clean aimed at the project root itself, or at
 *     anything outside the project (including ~ and /)
 *   * git push --force (use --force-with-lease) and pushes to the base branch,
 *     main or master
 *   * gh pr merge (and the merge API) in a repo factory works: the merge gate merges
 *   * reading secret files (dotenv, SSH keys, cloud credentials)
 */

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  baseName, dirName, expandUser, expandVars, finish, gitSubcommand, isWithin, loadPayload, otherUsersHome,
  type Payload, positional, program, realpath, resolve, splitCommands,
} from "./common.ts";

// \w with letters and digits of any script, as the patterns were written for.
const W = "\\p{L}\\p{N}_";
const SECRET_PATTERNS = [
  `(^|/)\\.env(\\.[${W}.-]+)?$`,
  "(^|/)id_(rsa|dsa|ecdsa|ed25519)$",
  "(^|/)\\.ssh/",
  "(^|/)\\.aws/credentials$",
  "(^|/)\\.netrc$",
  "(^|/)\\.npmrc$",
  "(^|/)\\.pypirc$",
  "(^|/)\\.docker/config\\.json$",
  "(^|/)\\.kube/config$",
  "\\.(pem|p12|pfx|key)$",
  "(^|/)credentials\\.json$",
  `(^|/)service-account[${W}.-]*\\.json$`,
  "(^|/)terraform\\.tfvars$",
  "(^|/)\\.sentryclirc$",
].map((p) => new RegExp(p.replaceAll("$", "\\n?$"), "u")); // $ also matched before a final newline
const SAFE_SECRET_SUFFIXES = [".example", ".sample", ".template", ".dist"];
const READERS = new Set([
  "cat", "less", "more", "head", "tail", "bat", "nl", "strings", "xxd", "od",
  "source", ".", "cp", "scp", "base64", "grep", "rg", "awk", "sed", "jq",
  "openssl", "curl", "tar", "zip",
]);
const PROTECTED = ["main", "master"];

function configFile(root: string): string {
  return process.env.FACTORY_CONFIG || join(root, ".claude", "factory.json");
}

/** base_branch plus any protected_branches from the project config. */
function configProtected(root: string): Set<string> {
  const names = new Set<string>();
  try {
    const cfg = JSON.parse(readFileSync(configFile(root), "utf8"));
    for (const b of Array.isArray(cfg.protected_branches) ? cfg.protected_branches : []) {
      if (typeof b === "string") names.add(b);
    }
    if (typeof cfg.base_branch === "string") names.add(cfg.base_branch);
  } catch {
    return new Set();
  }
  return names;
}

export function isSecret(path: string): boolean {
  const p = path.replaceAll("\\", "/");
  if (SAFE_SECRET_SUFFIXES.some((s) => p.endsWith(s))) return false;
  return SECRET_PATTERNS.some((pattern) => pattern.test(p));
}

// --- individual checks: return a reason to block, or null ---------------------

type Check = (words: string[], root: string, here: string) => string | null;

const checkWorktree: Check = (words, root, here) => {
  const { sub, args, dir } = gitSubcommand(words);
  if (sub !== "worktree" || args[0] !== "add") return null;
  const rest: string[] = [];
  let skip = false;
  for (const a of args.slice(1)) {
    if (skip) skip = false;
    else if (["-b", "-B", "--reason", "--orphan"].includes(a)) skip = true;
    else if (!a.startsWith("-")) rest.push(a);
  }
  if (!rest.length) return null;
  const target = resolve(rest[0]!, dir ? resolve(dir, here) : here);
  const allowed = join(root, ".claude", "worktrees");
  if (!isWithin(target, allowed) || realpath(target) === realpath(allowed)) {
    return `worktrees go under ${allowed}/ (got ${target}); use scripts/worktree.sh open <issue>`;
  }
  return null;
};

function dangerousTarget(target: string, root: string): string | null {
  const home = realpath(expandUser("~"));
  if (target.includes("$") || target.includes("`")) {
    // An unset or computed variable: `rm -rf $DIR/` is `rm -rf /` when DIR is empty.
    return `refusing to delete ${target}: the guard cannot tell where it points; spell the path out`;
  }
  if (target === "/" || target === home) return `refusing to delete ${target}`;
  if (target === root) return "refusing to delete the project root";
  // Lanes keep notes and screenshots in the temp folders and tidy up after.
  // Not when the project itself lives there: its neighbours are then projects too.
  for (const tmp of new Set([realpath(tmpdir()), realpath("/tmp")])) {
    if (target !== tmp && isWithin(target, tmp) && !isWithin(root, tmp)) return null;
  }
  if (!isWithin(target, root)) return `refusing to delete ${target}: it is outside the project (${root})`;
  return null;
}

/** A delete target, resolved and judged. `~someone` can't be resolved here, so it is refused. */
function judgeDelete(arg: string, here: string, root: string): string | null {
  if (otherUsersHome(expandVars(arg))) return `refusing to delete ${arg}: the guard cannot tell where it points; spell the path out`;
  return dangerousTarget(resolve(arg, here), root);
}

const checkDelete: Check = (words, root, here) => {
  const prog = program(words);
  if (["rm", "rmdir", "unlink", "shred"].includes(prog)) {
    for (let arg of positional(words.slice(1))) {
      if (["*", ".*"].includes(baseName(arg))) arg = dirName(arg) || "."; // `rm -rf *` empties the directory it names
      const reason = judgeDelete(arg, here, root);
      if (reason) return reason;
    }
  } else if (prog === "find" && (words.includes("-delete") || (words.includes("-exec") && words.includes("rm")))) {
    const starts: string[] = [];
    for (const w of words.slice(1)) {
      if (w.startsWith("-") || w === "(" || w === "!") break;
      starts.push(w);
    }
    for (const arg of starts.length ? starts : ["."]) {
      const reason = judgeDelete(arg, here, root);
      if (reason) return reason;
    }
  } else {
    const { sub, args, dir } = gitSubcommand(words);
    if (sub === "clean") {
      const base = dir ? resolve(dir, here) : here;
      if (!isWithin(base, root)) return `refusing git clean in ${base}: outside the project`;
      for (const arg of positional(args)) {
        if (!isWithin(resolve(arg, base), root)) return `refusing git clean on ${arg}: outside the project`;
      }
    }
  }
  return null;
};

function currentBranch(here: string): string | null {
  try {
    const out = execFileSync("git", ["-C", here, "symbolic-ref", "--quiet", "--short", "HEAD"], {
      encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

const checkPush: Check = (words, root, here) => {
  const { sub, args, dir } = gitSubcommand(words);
  if (sub !== "push") return null;
  for (const a of args) {
    if (["-f", "--force", "--mirror"].includes(a) || (a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("f"))) {
      return "force push blocked; use --force-with-lease on your own factory/* branch";
    }
    if (a === "--delete" || a === "-d") return "deleting remote branches by push is blocked";
  }
  const guarded = new Set([...PROTECTED, ...configProtected(root)]);
  const isGuarded = (branch: string | null) => branch !== null && guarded.has(branch);
  const refspecs = positional(args).slice(1); // first positional is the remote
  for (const spec of refspecs) {
    if (spec.startsWith("+")) return "force refspec (+) blocked; use --force-with-lease";
    if (spec.startsWith(":")) return "deleting remote branches by push is blocked";
    const dest = spec.slice(spec.indexOf(":") + 1).replaceAll("refs/heads/", "");
    if (guarded.has(dest) || (dest === "HEAD" && isGuarded(currentBranch(here)))) {
      return `direct push to ${dest} is blocked; open a PR (the merge gate merges)`;
    }
  }
  if (!refspecs.length) {
    const branch = currentBranch(dir ? resolve(dir, here) : here);
    if (isGuarded(branch)) return `you are on ${branch}; direct pushes to it are blocked`;
  }
  return null;
};

/** Only in a repo factory works; elsewhere merging by hand is the user's business. */
const checkMerge: Check = (words, root) => {
  if (program(words) !== "gh") return null;
  const byCli = words.some((w, i) => i >= 1 && w === "pr" && words[i + 1] === "merge");
  const byApi = words.includes("api") && words.some((w) => /pulls\/\d+\/merge\n?$/.test(w));
  if (!byCli && !byApi) return null;
  if (!(statSync(configFile(root), { throwIfNoEntry: false })?.isFile() ?? false)) return null;
  return "merging a PR directly is blocked: it skips the merge gate. Run scripts/merge-gate.sh "
    + "<pr> <reviewed-sha>; a PR held for a human is merged by that human";
};

const checkSecrets: Check = (words) => {
  const prog = program(words);
  if (!READERS.has(prog)) return null;
  for (const arg of words.slice(1)) {
    if (arg.startsWith("-") && !arg.includes("=")) continue;
    const value = arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg;
    const candidate = value.replace(/^[<@]+/, "").replace(/[*?.]+$/, ""); // `cat .env*` reads .env
    if (candidate && isSecret(candidate)) {
      return `${prog} on ${candidate} blocked: it looks like a secrets file. `
        + "To see which variables exist (names only), run the factory scripts/env-names.sh";
    }
  }
  return null;
};

const CHECKS: Check[] = [checkWorktree, checkDelete, checkPush, checkMerge, checkSecrets];

/** The reason to block this command, or null to allow it. */
export function evaluate(command: string, root: string, here: string): string | null {
  // Redirections like `< .env` are separate tokens; catch them here too.
  if (/<\s*\S*\.env(\s|$)/.test(command)) return "reading a dotenv file via redirection is blocked";
  for (const words of splitCommands(command)) {
    for (const check of CHECKS) {
      const reason = check(words, root, here);
      if (reason) return reason;
    }
  }
  return null;
}

export function projectRoot(payload: Payload): string {
  return realpath(process.env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd());
}

function main(): never {
  const payload = loadPayload();
  const command = payload.tool_name === "Bash" ? payload.tool_input?.command : null;
  if (typeof command !== "string" || !command) finish(null);
  const root = projectRoot(payload);
  finish(evaluate(command, root, realpath(payload.cwd || root)));
}

if (import.meta.main) main();
