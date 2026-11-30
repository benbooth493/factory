#!/usr/bin/env node
/**
 * readme-sync.ts — keep README.md's skills table in step with the skills.
 *
 * The table between <!-- skills:start --> and <!-- skills:end --> is generated
 * from each skills/<name>/SKILL.md `name` and `description`. With
 * skills/families.json it is split into groups, in order:
 *
 *   {"groups": [{"title": "You type", "skills": {"board": "", "collect": "Short brief"}},
 *               {"title": "The board runs", "skills": {"build": "", "qa": "", "review": ""}}]}
 *
 * (a plain {"<id>": {"title": ..., "skills": {...}}} map works too; other keys are ignored).
 * An empty brief uses the description's first sentence. Skills missing from
 * families.json go in a final "Other" group, so a new skill is never dropped.
 *
 * Usage:
 *   readme-sync.ts [--root DIR]          rewrite README.md if it is stale
 *   readme-sync.ts --check [--root DIR]  exit 1 if stale, write nothing (CI)
 *   readme-sync.ts --hook                PostToolUse: payload on stdin; when a
 *                                        <root>/skills/<name>/SKILL.md was written
 *                                        in a plugin repo (<root>/.claude-plugin/
 *                                        plugin.json), sync <root>/README.md.
 *                                        Always exits 0.
 *
 * Exit codes: 0 up to date or rewritten, 1 stale (--check), 2 bad input or usage
 * (no markers, unreadable families.json, a skill with no description).
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve as absolute } from "node:path";
import { parseArgs } from "node:util";
import { realpath } from "../hooks/common.ts";
import { isRecord, splitLines } from "./lib/text.ts";

const START = "<!-- skills:start -->", END = "<!-- skills:end -->";

/** The README or the skills can't produce a table: say why and exit 2. */
class SyncError extends Error {}

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/** `key: value` pairs, with `>`/`|` blocks and quoted values folded to one line. */
function frontmatter(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  const m = /^---\s*\n(.*?)\n---/s.exec(readFileSync(path, "utf8"));
  let key: string | null = null;
  for (const line of m ? splitLines(m[1]!) : []) {
    const kv = /^([A-Za-z_][\p{L}\p{N}_-]*):\s*(.*)$/u.exec(line);
    if (kv && !/^\s/.test(line)) {
      const value = kv[2]!.trim();
      const folded = [">", ">-", "|", "|-"].includes(value);
      out[kv[1]!] = folded ? "" : value.replace(/^["']+|["']+$/g, "");
      key = folded ? kv[1]! : null;
    } else if (key !== null && line.trim()) {
      out[key] = `${out[key]} ${line.trim()}`.trim();
    }
  }
  return out;
}

/** The first sentence. */
const brief = (description: string): string => description.trim().split(/(?<=[.!?])\s/)[0]!;
const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

function render(root: string): string {
  const skillsDir = join(root, "skills");
  const found = new Map<string, Record<string, string>>();
  for (const name of statSync(skillsDir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(skillsDir).sort() : []) {
    const file = join(skillsDir, name, "SKILL.md");
    if (!isFile(file)) continue;
    const fm = frontmatter(file);
    if (!fm.description) throw new SyncError(`skills/${name}/SKILL.md has no description`);
    found.set(name, fm);
  }
  const all = (): Array<[string, string]> => [...found].map(([skill, fm]) => [skill, brief(fm.description!)]);

  const groups: Array<[title: unknown, rows: Array<[skill: string, text: string]>]> = [];
  const familiesPath = join(skillsDir, "families.json");
  if (existsSync(familiesPath)) {
    let families: unknown;
    try {
      families = JSON.parse(readFileSync(familiesPath, "utf8"));
    } catch (e) {
      throw new SyncError(`cannot read skills/families.json: ${(e as Error).message}`);
    }
    // Either {"groups": [{title, skills}]} or {"<id>": {title, skills}}.
    const fams: unknown[] = isRecord(families) ? (Array.isArray(families.groups) ? families.groups : Object.values(families)) : [];
    const listed = new Set<string>();
    for (const fam of fams) {
      if (!isRecord(fam) || !isRecord(fam.skills)) continue;
      const rows: Array<[string, string]> = [];
      for (const [skill, text] of Object.entries(fam.skills)) {
        if (!found.has(skill)) continue;
        listed.add(skill);
        rows.push([skill, text ? String(text) : brief(found.get(skill)!.description!)]);
      }
      groups.push([fam.title, rows]);
    }
    const rest = all().filter(([skill]) => !listed.has(skill));
    if (rest.length) groups.push(["Other", rest]);
  } else {
    groups.push([null, all()]);
  }

  const parts: string[] = [];
  for (const [title, rows] of groups) {
    if (!rows.length) continue;
    if (title) parts.push(`**${title}**`, "");
    parts.push("| Skill | What it does |", "|---|---|");
    for (const [skill, text] of rows) parts.push(`| [\`${found.get(skill)!.name || skill}\`](skills/${skill}/SKILL.md) | ${cell(text)} |`);
    parts.push("");
  }
  return parts.join("\n");
}

/** The README with the table between the markers regenerated. */
function synced(root: string, text: string): string {
  const start = text.indexOf(START), end = text.indexOf(END);
  if (start === -1 || end === -1 || start > end) throw new SyncError(`README.md needs ${START} and ${END} markers`);
  const rest = text.slice(start + START.length);
  return `${text.slice(0, start)}${START}\n${render(root)}${END}${rest.slice(rest.indexOf(END) + END.length)}`;
}

function sync(root: string, check: boolean): number {
  const readme = join(root, "README.md");
  let current: string, fresh: string;
  try {
    current = readFileSync(readme, "utf8");
    fresh = synced(root, current);
  } catch (e) {
    if (!(e instanceof SyncError) && !(e as NodeJS.ErrnoException).code) throw e;
    console.error(`readme-sync: ${(e as Error).message}`);
    return 2;
  }
  if (fresh === current) return 0;
  if (check) {
    console.error("readme-sync: README.md skills table is stale; run scripts/readme-sync.ts");
    return 1;
  }
  writeFileSync(readme, fresh);
  console.log("readme-sync: README.md updated");
  return 0;
}

/** Repo root for an edited <root>/skills/<name>/SKILL.md, if its README has markers. */
function hookRoot(payload: Record<string, unknown>): string | null {
  const input = isRecord(payload.tool_input) ? payload.tool_input : {};
  let path = typeof input.file_path === "string" ? input.file_path : "";
  if (basename(path) !== "SKILL.md") return null;
  if (!isAbsolute(path)) path = join(typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd(), path);
  const skills = dirname(dirname(realpath(path)));
  if (basename(skills) !== "skills") return null;
  const root = dirname(skills);
  // Only plugin repos: an installed factory must not rewrite users' READMEs.
  if (!isFile(join(root, ".claude-plugin", "plugin.json"))) return null;
  try {
    return readFileSync(join(root, "README.md"), "utf8").includes(START) ? root : null;
  } catch {
    return null;
  }
}

export function main(argv: string[]): number {
  let opt;
  try {
    opt = parseArgs({ args: argv, options: { check: { type: "boolean" }, hook: { type: "boolean" }, root: { type: "string" } } }).values;
  } catch (e) {
    console.error(`readme-sync: ${(e as Error).message}`);
    return 2;
  }
  if (opt.hook) {
    try {
      const payload: unknown = JSON.parse(readFileSync(0, "utf8"));
      const root = isRecord(payload) ? hookRoot(payload) : null;
      if (root) sync(root, false);
    } catch {
      // a hook never fails the edit it follows
    }
    return 0;
  }
  return sync(absolute(opt.root ?? dirname(import.meta.dirname)), opt.check ?? false);
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
