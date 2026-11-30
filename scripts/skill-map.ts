#!/usr/bin/env node
/**
 * skill-map.ts — build factory's skill map from the files on disk.
 *
 * Usage (from the repo root):
 *
 *   skill-map.ts [--root DIR] [--json]  [--out FILE] [--source-base URL]
 *
 * Nodes are the skills (skills/<name>/SKILL.md), the scripts (scripts/<file>)
 * and the hooks (hooks/hooks.json and the files it runs). Edges are found in
 * the text, not typed in: a SKILL.md that names `scripts/board.sh`, `board.sh`,
 * `skills/build/` or `/factory:collect` uses that script or skill, and
 * scripts call each other the way visual.ts's import scan sees it.
 * skills/families.json says which skills you type and which the board runs;
 * a skill it doesn't list is placed by its description ("not for direct use"
 * means the board runs it). --json prints the spec; otherwise the page is
 * rendered with visual.ts.
 *
 * Exit codes: 0 ok, 1 the page could not be rendered, 2 bad usage.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve as absolute } from "node:path";
import { parseArgs } from "node:util";
import { escapeRegExp } from "./lib/text.ts";
import * as visual from "./visual.ts";

export const YOU_TYPE = "you-type", BOARD_RUNS = "board-runs";

// biome-ignore lint/suspicious/noExplicitAny: families.json and hooks.json are read loosely
type Dict = Record<string, any>;
export type Skill = { name: string; dir: string; group: string; blurb: string; description: string; hint: string; path: string; text: string };

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const isDir = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
const listDir = (path: string): string[] => (isDir(path) ? readdirSync(path).sort() : []);

/** `key: value` lines from the block between the first two --- lines; quotes are removed. */
function frontmatter(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const m = /^---\s*\n(.*?)\n---\s*\n/s.exec(text);
  for (const line of m ? m[1]!.split("\n") : []) {
    const k = /^([A-Za-z][\p{L}\p{N}_-]*):\s*(.*)$/u.exec(line);
    if (!k) continue;
    let v = k[2]!.trim();
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(["\\])/g, "$1");
    else if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1).replaceAll("''", "'");
    out[k[1]!] = v;
  }
  return out;
}

function firstSentence(text: string): string {
  const s = text.trim();
  return (/^(.+?[.!?])(\s|$)/s.exec(s)?.[1] ?? s).trim();
}

export function loadFamilies(root: string): Dict {
  try {
    return JSON.parse(readFileSync(join(root, "skills", "families.json"), "utf8"));
  } catch {
    return { groups: [] };
  }
}

/** The skills on disk, in families order, then the rest by name. */
export function readSkills(root: string, fam: Dict): Skill[] {
  const groups: Dict[] = fam.groups ?? [];
  const where = new Map<string, [group: string | null, blurb: string]>();
  for (const g of groups) for (const [name, blurb] of Object.entries(g.skills ?? {})) where.set(name, [g.id ?? null, String(blurb ?? "")]);
  const found = new Map<string, Skill>();
  for (const dir of listDir(join(root, "skills"))) {
    const file = join(root, "skills", dir, "SKILL.md");
    if (!isFile(file)) continue;
    const text = readFileSync(file, "utf8");
    const fm = frontmatter(text);
    const name = fm.name || dir;
    const description = fm.description ?? "";
    const [listed, blurb] = where.get(name) ?? [null, ""];
    const group = listed || (/not for direct use|run by the factory orchestrator/i.test(description) ? BOARD_RUNS : YOU_TYPE);
    found.set(name, {
      name, dir, group, blurb: blurb || firstSentence(description), description, hint: fm["argument-hint"] ?? "",
      path: `skills/${dir}/SKILL.md`, text,
    });
  }
  const order = groups.flatMap((g) => Object.keys(g.skills ?? {})).filter((n) => found.has(n));
  return [...order, ...[...found.keys()].sort().filter((n) => !order.includes(n))].map((n) => found.get(n)!);
}

function listScripts(root: string, hidden: Set<string>): string[] {
  const dir = join(root, "scripts");
  return listDir(dir).filter((f) => {
    const path = join(dir, f);
    return isFile(path) && !f.startsWith(".") && !f.startsWith("_") && !hidden.has(`scripts/${f}`)
      && (extname(f) in visual.CODE_EXT || visual.shebang(path));
  }).map((f) => join(dir, f));
}

/** Files hooks/hooks.json runs, in order: [file, event, matcher]. */
function hookFiles(root: string): Array<[file: string, event: string, matcher: string]> {
  let cfg: Dict;
  try {
    cfg = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf8"));
  } catch {
    return [];
  }
  const out: Array<[string, string, string]> = [];
  for (const [event, entries] of Object.entries((cfg.hooks ?? {}) as Dict)) {
    for (const entry of entries as Dict[]) {
      for (const hook of (entry.hooks ?? []) as Dict[]) {
        for (const m of String(hook.command ?? "").matchAll(/hooks\/([\p{L}\p{N}_.-]+)/gu)) out.push([m[1]!, event, entry.matcher ?? "*"]);
      }
    }
  }
  return out;
}

const lineCount = (text: string): number => text.split("\n").length - 1 || 1;

export function buildSpec(start: string): Dict {
  const root = absolute(start);
  const fam = loadFamilies(root);
  const skills = readSkills(root, fam);
  const names = new Set(skills.map((s) => s.name));
  const scripts = listScripts(root, new Set<string>(fam.hidden ?? []));
  const nodes: Dict[] = [];
  const edges: Dict[] = [];
  const edge = (from: string, to: string, label = "") => {
    if (from !== to && !edges.some((e) => e.from === from && e.to === to)) edges.push({ from, to, label });
  };

  for (const s of skills) {
    const lane = s.group === BOARD_RUNS;
    let detail = s.blurb;
    const use = /\bUse (?:for|when) (.*)$/s.exec(s.description);
    if (use) detail += `\n\nUse for ${use[1]!.trim()}`;
    if (s.hint) detail += `\n\nArguments: \`${s.hint}\``;
    nodes.push({
      id: `skill:${s.name}`, label: lane ? s.name : `/factory:${s.name}`, kind: lane ? "lane" : "skill",
      sub: lane ? "board lane" : s.hint || "skill", detail, source: s.path, col: lane ? 1 : 0,
    });
  }
  for (const s of skills) {
    const from = `skill:${s.name}`;
    for (const m of s.text.matchAll(/skills\/\{([\p{L}\p{N}_,\s-]+)\}/gu)) {
      for (const n of m[1]!.split(",")) if (names.has(n.trim())) edge(from, `skill:${n.trim()}`, "runs");
    }
    for (const m of s.text.matchAll(/(?:skills\/([\p{L}\p{N}_-]+)\/|\/factory:([\p{L}\p{N}_-]+))/gu)) {
      const n = m[1] || m[2]!;
      if (names.has(n)) edge(from, `skill:${n}`, m[1] ? "reads" : "");
    }
    for (const p of scripts) {
      // the script's name on its own: not part of a longer word or path segment
      if (new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(basename(p))}(?![\\p{L}\\p{N}_-])`, "u").test(s.text)) edge(from, `script:scripts/${basename(p)}`);
    }
  }
  for (const p of scripts) {
    const rel = `scripts/${basename(p)}`;
    const text = visual.read(p);
    const lang = visual.langOf(p, text);
    const lines = lineCount(text);
    nodes.push({
      id: `script:${rel}`, label: basename(p), kind: "script", sub: `${lang} · ${lines} lines`, detail: visual.describe(text, lang),
      source: `${rel}:1-${lines}`, col: 2,
    });
  }
  const scriptIds = new Set(scripts.map((p) => `script:scripts/${basename(p)}`));
  for (const [a, b] of visual.importGraph(join(root, "scripts"), scripts, root)) {
    if (scriptIds.has(`script:${a}`) && scriptIds.has(`script:${b}`)) edge(`script:${a}`, `script:${b}`, "calls");
  }
  const hooks = hookFiles(root);
  if (hooks.length) {
    nodes.push({
      id: "hook:hooks.json", label: "hooks.json", kind: "hook", sub: "fires on every tool call",
      detail: "Claude Code runs these before each matching tool call. A block exits 2 and tells Claude why, so it can correct course.",
      source: "hooks/hooks.json", col: 3,
    });
  }
  const seen = new Set<string>();
  for (const [file, event, matcher] of hooks) {
    if (seen.has(file)) continue;
    seen.add(file);
    const path = join(root, "hooks", file);
    const text = visual.read(path);
    nodes.push({
      id: `hook:${file}`, label: file, kind: "hook", sub: `${event} · ${matcher}`, detail: visual.describe(text, visual.langOf(path, text)),
      source: `hooks/${file}`, col: 4,
    });
    edge("hook:hooks.json", `hook:${file}`, matcher);
  }
  return {
    kind: "skillmap", title: "factory skill map",
    subtitle: "Every skill, script and hook, and what uses what. Built from the files in the repo.",
    meta: { skills: String(skills.length), scripts: String(scripts.length), hooks: String(seen.size), links: String(edges.length) },
    diagrams: [{
      title: "Skills → scripts → hooks", caption: "Click a box for what it does, its source, and what it uses.",
      columns: ["You type", "The board runs", "Scripts", "Hooks", ""], align: "top", nodes, edges,
    }],
    slug: "skill-map",
  };
}

export function main(argv: string[]): number {
  let opt;
  try {
    opt = parseArgs({ args: argv, options: { root: { type: "string" }, json: { type: "boolean" }, out: { type: "string" }, "source-base": { type: "string" } } }).values;
  } catch (e) {
    console.error(`skill-map: ${(e as Error).message}`);
    return 2;
  }
  const root = opt.root ?? visual.repoRoot(import.meta.dirname);
  const spec = buildSpec(root);
  if (opt.json) {
    console.log(JSON.stringify(spec, null, 2));
    return 0;
  }
  try {
    const out = opt.out || visual.defaultOut(root, spec);
    console.log(JSON.stringify({ out, bytes: visual.writePage(out, visual.renderPage(spec, opt["source-base"] ?? null)) }));
    return 0;
  } catch (e) {
    if (!(e instanceof visual.VisualError)) throw e;
    console.error(e.message);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
