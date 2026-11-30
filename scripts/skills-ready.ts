#!/usr/bin/env node
/**
 * skills-ready.ts — are the skills factory's lanes lean on actually installed?
 *
 * factory requires three outside skill packs: Matt Pocock's skills, impeccable
 * and humanizer. A lane that reaches for a missing skill improvises instead, so
 * the board checks first and stops with install instructions. Read-only: this
 * never installs anything.
 *
 * Usage:
 *   skills-ready.ts --all                     every lane
 *   skills-ready.ts --lane build --kind bug   one lane (kind: bug|feature|refactor)
 *   skills-ready.ts --lane build              build for any kind
 *   skills-ready.ts --skill mattpocock-skills:grilling   one named skill
 *   add --json for machine output; --home / --project to point at other dirs (tests)
 *
 * Exit codes: 0 every required skill resolves, 10 something required is
 * missing (install instructions on stderr), 2 bad usage.
 *
 * Where Claude Code finds skills, and so where this looks:
 *   plain name `tdd`            <project>/.claude/skills/tdd/SKILL.md, then ~/.claude/skills/tdd/SKILL.md
 *   plugin name `pack:skill`    an installed, enabled plugin called `pack`
 *                               (~/.claude/plugins/installed_plugins.json → installPath),
 *                               in its skills/ dir or the dirs its plugin.json `skills`
 *                               names; else a bare `skill` folder in the dirs above
 *                               (where `npx skills add` puts it)
 * A skill counts only when its SKILL.md is a readable, non-empty file. A plugin
 * switched off in settings.json `enabledPlugins` doesn't count.
 */

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, normalize, resolve as absolute } from "node:path";
import { parseArgs } from "node:util";
import { isRecord, splitLines } from "./lib/text.ts";

const M = "mattpocock-skills:";

export type Requirement = "required" | "optional";
export type Row = [skill: string, requirement: Requirement];

// lane -> [skill, requirement]; build also has per-kind rows.
export const REGISTRY: Record<string, Row[]> = {
  build: [[M + "tdd", "required"], ["ponytail:ponytail", "optional"]],
  qa: [[M + "tdd", "required"], [M + "diagnosing-bugs", "required"]],
  review: [[M + "code-review", "required"], [M + "codebase-design", "required"], ["ponytail:ponytail-review", "optional"]],
  collect: [[M + "improve-codebase-architecture", "required"]],
  "ui-refine-loop": [["impeccable:impeccable", "required"]],
  writing: [["humanizer:humanizer", "required"]],
  lint: [[M + "grilling", "optional"]],
};
const BUILD_KINDS: Record<string, string[]> = {
  bug: [M + "diagnosing-bugs"],
  feature: [M + "implement", M + "codebase-design"],
  refactor: [M + "codebase-design"],
};
// What a lane does when an optional skill is missing.
const FALLBACKS: Record<string, string> = {
  "ponytail:ponytail": "build the simplest thing that meets the criteria; no new abstraction without a second caller",
  "ponytail:ponytail-review": "flag over-engineering in review: layers, options or abstractions no criterion asks for",
  [M + "grilling"]: "ask the user one question at a time until each criterion is checkable",
};
// How to install each pack in Claude Code. Checked against each repo's README
// and .claude-plugin/marketplace.json on 2026-10-27; ponytail is unverified.
const INSTALL: Record<string, string> = {
  "mattpocock-skills": "/plugin install mattpocock-skills@claude-plugins-official\n"
    + "(or: /plugin marketplace add mattpocock/skills, then\n"
    + " /plugin install mattpocock-skills@mattpocock)",
  impeccable: "/plugin marketplace add pbakaus/impeccable\n/plugin install impeccable@impeccable",
  humanizer: "/plugin marketplace add blader/humanizer\n/plugin install humanizer@humanizer",
  ponytail: "optional; install source not verified by factory",
};

export function requiredFor(lane: string, kind?: string): Row[] {
  const rows = [...REGISTRY[lane]!];
  if (lane === "build") {
    for (const k of kind ? [kind] : Object.keys(BUILD_KINDS)) {
      for (const skill of BUILD_KINDS[k] ?? []) rows.push([skill, "required"]);
    }
  }
  const seen = new Set<string>();
  return rows.filter(([name]) => !seen.has(name) && seen.add(name));
}

// --- resolution --------------------------------------------------------------

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function isDir(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** The real path, or the absolute path when it does not exist. */
function realpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return absolute(path);
  }
}

/** The file's real path when it is a readable, non-empty file. */
function readable(path: string): string | null {
  try {
    const real = realpathSync(path);
    return isFile(real) && readFileSync(real, "utf8").trim() ? real : null;
  } catch {
    return null;
  }
}

function loadJson(path: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(data) ? data : {};
  } catch {
    return {};
  }
}

function frontmatterName(skillMd: string): string | null {
  let text: string;
  try {
    text = readFileSync(skillMd, "utf8").slice(0, 4096);
  } catch {
    return null;
  }
  const front = /^---\s*\n(.*?)\n---/s.exec(text);
  const name = front && /^name:\s*['"]?([^'"\n]+?)['"]?\s*$/m.exec(front[1]!);
  return name ? name[1]!.trim() : null;
}

export class Inventory {
  home: string;
  project: string;
  skillDirs: string[];
  plugins = new Map<string, string[]>(); // plugin name -> install paths
  disabled = new Set<string>();
  searched: string[];

  constructor(home: string, project: string) {
    this.home = home;
    this.project = project;
    this.skillDirs = [join(project, ".claude", "skills"), join(home, ".claude", "skills")];
    this.searched = [...this.skillDirs];
    this.loadPlugins();
  }

  private loadPlugins(): void {
    for (const path of [
      join(this.home, ".claude", "settings.json"),
      join(this.project, ".claude", "settings.json"),
      join(this.project, ".claude", "settings.local.json"),
    ]) {
      const enabled = loadJson(path).enabledPlugins;
      for (const [key, on] of Object.entries(isRecord(enabled) ? enabled : {})) {
        if (on === false) this.disabled.add(key);
        else this.disabled.delete(key);
      }
    }
    const manifest = join(this.home, ".claude", "plugins", "installed_plugins.json");
    this.searched.push(manifest);
    const plugins = loadJson(manifest).plugins;
    for (const [key, installs] of Object.entries(isRecord(plugins) ? plugins : {})) {
      if (this.disabled.has(key) || !Array.isArray(installs)) continue;
      const name = key.split("@", 1)[0]!;
      for (const item of installs as unknown[]) {
        if (!isRecord(item) || typeof item.installPath !== "string") continue;
        const scoped = item.scope === "project" || item.scope === "local";
        if (scoped && typeof item.projectPath === "string" && item.projectPath
          && realpath(item.projectPath) !== realpath(this.project)) continue;
        this.plugins.set(name, [...(this.plugins.get(name) ?? []), item.installPath]);
      }
    }
  }

  /** skill name -> SKILL.md for one installed plugin. */
  private pluginSkills(install: string): Map<string, string> {
    const found = new Map<string, string>();
    const keep = (name: string, md: string) => { if (!found.has(name)) found.set(name, md); };
    const extra = loadJson(join(install, ".claude-plugin", "plugin.json")).skills;
    const named = typeof extra === "string" ? [extra] : Array.isArray(extra) ? (extra as unknown[]) : [];
    const roots = [join(install, "skills")];
    for (const p of named) if (typeof p === "string") roots.push(normalize(join(install, p)));
    for (const root of roots) {
      const direct = join(root, "SKILL.md");
      if (isFile(direct)) { // the path is itself one skill
        keep(frontmatterName(direct) ?? basename(root), direct);
      } else if (isDir(root)) {
        for (const child of readdirSync(root).sort()) {
          const md = join(root, child, "SKILL.md");
          if (isFile(md)) keep(child, md);
        }
      }
    }
    return found;
  }

  resolve(name: string): string | null {
    const cut = name.lastIndexOf(":");
    const pack = cut === -1 ? "" : name.slice(0, cut);
    const skill = name.slice(cut + 1);
    if (pack) {
      for (const install of this.plugins.get(pack) ?? []) {
        const md = this.pluginSkills(install).get(skill);
        const hit = md ? readable(md) : null;
        if (hit) return hit;
      }
    }
    for (const dir of this.skillDirs) {
      const hit = readable(join(dir, skill, "SKILL.md"));
      if (hit) return hit;
    }
    return null;
  }
}

// --- report ------------------------------------------------------------------

export type Status = "resolved" | "missing" | "fallback" | "skipped";
export type Report = {
  lane: string; skill: string; requirement: Requirement; status: Status; path: string | null; fallback: string | null;
};

function check(inv: Inventory, wanted: Array<[lane: string, skill: string, req: Requirement]>): Report[] {
  return wanted.map(([lane, skill, requirement]) => {
    const path = inv.resolve(skill);
    const status: Status = path ? "resolved"
      : requirement === "optional" ? (skill in FALLBACKS ? "fallback" : "skipped") : "missing";
    return { lane, skill, requirement, status, path, fallback: status === "fallback" ? FALLBACKS[skill]! : null };
  });
}

function instructions(rows: Report[]): string {
  const missing = rows.filter((r) => r.status === "missing").map((r) => r.skill);
  const packOf = (skill: string) => skill.split(":", 1)[0]!;
  const out: string[] = [];
  for (const pack of new Set(missing.map(packOf))) {
    const names = [...new Set(missing.filter((s) => packOf(s) === pack))].sort().join(", ");
    out.push(`missing ${names}. Install in Claude Code, then restart the session:`);
    for (const line of splitLines(INSTALL[pack] ?? `install the ${pack} skill`)) out.push("  " + line);
  }
  return out.join("\n");
}

function usage(message: string): number {
  console.error(`skills-ready: ${message}`);
  console.error("usage: skills-ready.ts (--all | --lane LANE [--kind KIND] | --skill NAME ...) [--json] [--home DIR] [--project DIR]");
  return 2;
}

export function main(argv: string[]): number {
  let opt;
  try {
    opt = parseArgs({
      args: argv,
      options: {
        all: { type: "boolean" }, lane: { type: "string" }, skill: { type: "string", multiple: true },
        kind: { type: "string" }, home: { type: "string" }, project: { type: "string" }, json: { type: "boolean" },
      },
    }).values;
  } catch (e) {
    return usage((e as Error).message);
  }
  const picked = [opt.all, opt.lane !== undefined, opt.skill !== undefined].filter(Boolean).length;
  if (picked !== 1) return usage("give exactly one of --all, --lane, --skill");
  if (opt.lane !== undefined && !(opt.lane in REGISTRY)) return usage(`--lane must be one of ${Object.keys(REGISTRY).sort().join(", ")}`);
  if (opt.kind && opt.lane !== "build") return usage("--kind goes with --lane build");
  if (opt.kind && !(opt.kind in BUILD_KINDS)) return usage(`--kind must be one of ${Object.keys(BUILD_KINDS).join(", ")}`);

  const home = opt.home ?? (process.env.FACTORY_SKILLS_HOME || homedir());
  const project = opt.project ?? (process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const inv = new Inventory(absolute(home), absolute(project));
  const wanted: Array<[string, string, Requirement]> = opt.all
    ? Object.keys(REGISTRY).flatMap((lane) => requiredFor(lane).map(([n, r]): [string, string, Requirement] => [lane, n, r]))
    : opt.lane !== undefined
      ? requiredFor(opt.lane, opt.kind).map(([n, r]) => [opt.lane!, n, r])
      : (opt.skill ?? []).map((n) => ["skill", n, "required"]);
  const rows = check(inv, wanted);
  const ready = !rows.some((r) => r.status === "missing");

  if (opt.json) {
    console.log(JSON.stringify({ ready, skills: rows, searched: inv.searched }, null, 2));
  } else {
    const marks: Record<Status, string> = { resolved: "✓", missing: "✗", fallback: "~", skipped: "-" };
    for (const r of rows) {
      const note = r.path ?? (r.fallback ? "fallback: " + r.fallback : r.requirement);
      console.log(`${marks[r.status]} ${r.lane.padEnd(14)} ${r.skill.padEnd(44)} ${note}`);
    }
    console.log(ready ? "ready" : "not ready");
  }
  if (!ready) {
    console.error(instructions(rows));
    return 10;
  }
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
