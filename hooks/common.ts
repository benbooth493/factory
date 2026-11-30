/**
 * common.ts — shared helpers for factory's PreToolUse guard hooks.
 *
 * Every guard reads the hook payload from stdin, decides, and either exits 0
 * (allow) or prints a reason to stderr and exits 2 (block; Claude sees the
 * reason and can correct course). No dependencies.
 *
 * The path and shell helpers keep the meaning of the Python functions the
 * guards were written against (os.path, shlex): a guard that reads a command
 * differently from before is a guard with a hole in it.
 */

import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, sep } from "node:path";

export type Payload = {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
};

/** The hook payload from stdin; {} when it is missing or not a JSON object. */
export function loadPayload(): Payload {
  try {
    const data: unknown = JSON.parse(readFileSync(0, "utf8"));
    return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Payload) : {};
  } catch {
    return {};
  }
}

/** Exit the hook: 2 with the reason on stderr blocks the tool call, 0 allows it. */
export function finish(reason: string | null): never {
  if (reason) console.error(`factory guard: ${reason}`);
  process.exit(reason ? 2 : 0);
}

// --- paths, as os.path has them ---------------------------------------------

/**
 * The physical path: symlinks resolved one part at a time, and a part that
 * does not exist kept as written. `..` is applied after the links before it,
 * as the kernel does: /tmp/../etc is /private/etc where /tmp is a link.
 * A link to a missing target resolves to that target, so `rm dead-link/x`
 * is judged by where it would write.
 */
export function realpath(path: string, depth = 0): string {
  let real = "/";
  for (const part of (isAbsolute(path) ? path : `${process.cwd()}/${path}`).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      real = real.slice(0, real.lastIndexOf("/")) || "/";
      continue;
    }
    const next = real === "/" ? `/${part}` : `${real}/${part}`;
    try {
      real = realpathSync(next);
    } catch {
      real = depth < 40 ? (deadLink(next, real, depth) ?? next) : next;
    }
  }
  return real;
}

/** Where a link that realpathSync could not follow points, or null when it is not a link. */
function deadLink(link: string, parent: string, depth: number): string | null {
  try {
    const target = readlinkSync(link);
    return realpath(isAbsolute(target) ? target : `${parent}/${target}`, depth + 1);
  } catch {
    return null;
  }
}

/** `$NAME` and `${NAME}` from the environment; an unset one stays as written. */
export function expandVars(path: string): string {
  return path.replace(/\$(\w+|\{[^}]*\})/g, (whole, name: string) => {
    const value = process.env[name.startsWith("{") ? name.slice(1, -1) : name];
    return value === undefined ? whole : value;
  });
}

/** True for `~someone/...` naming another user: their home can't be looked up here. */
export function otherUsersHome(path: string): boolean {
  const user = /^~([^/]+)/.exec(path)?.[1];
  return user !== undefined && user !== currentUser();
}

function currentUser(): string | null {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}

/** `~` and `~/x` (and `~me/x`) to the home directory. */
export function expandUser(path: string): string {
  const m = /^~([^/]*)/.exec(path);
  if (!m || (m[1] && m[1] !== currentUser())) return path;
  const home = homedir();
  return (home.replace(/\/+$/, "") + path.slice(m[0].length)) || "/";
}

export function resolve(path: string, base: string): string {
  // Variables first: `rm -rf $HOME` must resolve to the home directory.
  const expanded = expandUser(expandVars(path));
  // Another user's home can't be looked up from node. It is never inside the
  // project, so place it at the root, where every guard treats it as outside.
  if (otherUsersHome(expanded)) return `/${expanded}`;
  return realpath(isAbsolute(expanded) ? expanded : `${base}${sep}${expanded}`);
}

export function isWithin(path: string, root: string): boolean {
  const p = realpath(path), r = realpath(root);
  return p === r || p.startsWith(r.replace(/\/+$/, "") + sep);
}

/** Everything after the last slash: "" for "a/", unlike node's basename. */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Everything before the last slash, without trailing slashes: "" for "x". */
export function dirName(path: string): string {
  const head = path.slice(0, path.lastIndexOf("/") + 1);
  return /^\/*$/.test(head) ? head : head.replace(/\/+$/, "");
}

// --- shell lines --------------------------------------------------------------

const PUNCTUATION = ";&|()";
const WHITESPACE = " \t\r\n";

/**
 * Words of a shell line, as Python's shlex gives them in POSIX mode with
 * punctuation_chars=";&|()", whitespace_split on and no comment character:
 * quotes and backslashes are resolved, and runs of ; & | ( ) are words of
 * their own. Throws on an unclosed quote or a trailing backslash.
 */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  const chars = [...line];
  let i = 0;
  let pushed: string | null = null;
  let state: string | null = " ";
  let escaped = " "; // the state a backslash returns to
  let token = "";
  let quoted = false;
  const emit = () => {
    if (token !== "" || quoted) words.push(token);
    token = "";
    quoted = false;
  };
  while (state !== null) {
    let c: string | undefined;
    if (pushed !== null) {
      c = pushed;
      pushed = null;
    } else {
      c = chars[i++];
    }
    if (state === " ") {
      if (c === undefined) state = null;
      else if (WHITESPACE.includes(c)) { if (token !== "" || quoted) emit(); }
      else if (c === "\\") { escaped = "a"; state = c; }
      else if (PUNCTUATION.includes(c)) { token = c; state = "c"; }
      else if (c === "'" || c === '"') state = c;
      else { token = c; state = "a"; }
    } else if (state === "'" || state === '"') {
      quoted = true;
      if (c === undefined) throw new SyntaxError("No closing quotation");
      if (c === state) state = "a";
      else if (c === "\\" && state === '"') { escaped = state; state = c; }
      else token += c;
    } else if (state === "\\") {
      if (c === undefined) throw new SyntaxError("No escaped character");
      // Inside double quotes a backslash stays unless it escapes \ or ".
      if (escaped === '"' && c !== "\\" && c !== '"') token += "\\";
      token += c;
      state = escaped;
    } else { // "a": in a word; "c": in a run of punctuation
      if (c === undefined) { state = null; emit(); }
      else if (WHITESPACE.includes(c)) { state = " "; emit(); }
      else if (state === "c") {
        if (PUNCTUATION.includes(c)) token += c;
        else { pushed = c; state = " "; emit(); }
      }
      else if (c === "'" || c === '"') state = c;
      else if (c === "\\") { escaped = "a"; state = c; }
      else if (!PUNCTUATION.includes(c)) token += c;
      else { pushed = c; state = " "; emit(); }
    }
  }
  return words;
}

/**
 * Split a shell line into simple commands, each a list of words.
 *
 * Not a full shell parser: good enough to see through `a && b; c | d`.
 * If the line can't be tokenised (unbalanced quotes) we fall back to
 * whitespace splitting so a guard still gets a look at it.
 */
export function splitCommands(command: string): string[][] {
  let tokens: string[];
  try {
    tokens = shellWords(command);
  } catch {
    tokens = command.split(/[\s\x1c-\x1f\x85]+/).filter(Boolean);
  }
  const commands: string[][] = [[]];
  for (const tok of tokens) {
    // A separator: a run of ; & | ( ), an empty "" word, or an escaped line break.
    if (tok === "\n" || [...tok].every((ch) => PUNCTUATION.includes(ch))) {
      if (commands.at(-1)!.length) commands.push([]);
    } else {
      commands.at(-1)!.push(tok);
    }
  }
  return commands.filter((c) => c.length).map(stripPrefixes);
}

const WRAPPERS = new Set(["sudo", "command", "env", "nice", "nohup", "time", "exec", "xargs"]);
const IDENTIFIER = /^[\p{ID_Start}_][\p{ID_Continue}]*$/u;

/** Drop env assignments and wrappers like sudo/command/env/nice. */
export function stripPrefixes(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (w.includes("=") && !w.startsWith("-") && IDENTIFIER.test(w.slice(0, w.indexOf("=")))) {
      i++;
    } else if (WRAPPERS.has(w)) {
      i++;
      // skip wrapper flags such as `sudo -u root` / `env -i`
      while (i < words.length && words[i]!.startsWith("-")) i++;
    } else {
      break;
    }
  }
  return words.slice(i);
}

export function program(words: string[]): string {
  return words.length ? baseName(words[0]!) : "";
}

export type GitCall = { sub: string; args: string[]; dir: string | null };

/** For `git [-C dir] [-c k=v] sub args...`: the subcommand, its args and the -C dir. */
export function gitSubcommand(words: string[]): GitCall {
  if (program(words) !== "git") return { sub: "", args: [], dir: null };
  let i = 1;
  let dir: string | null = null;
  while (i < words.length && words[i]!.startsWith("-")) {
    if (["-C", "-c", "--git-dir", "--work-tree"].includes(words[i]!)) {
      if (words[i] === "-C" && i + 1 < words.length) dir = words[i + 1]!;
      i += 2;
    } else {
      i++;
    }
  }
  return i >= words.length ? { sub: "", args: [], dir } : { sub: words[i]!, args: words.slice(i + 1), dir };
}

/** The arguments that are not flags; everything after a `--` counts. */
export function positional(args: string[]): string[] {
  const out: string[] = [];
  let afterDashes = false;
  for (const a of args) {
    if (a === "--" && !afterDashes) afterDashes = true;
    else if (afterDashes || !a.startsWith("-")) out.push(a);
  }
  return out;
}
