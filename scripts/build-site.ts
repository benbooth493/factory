#!/usr/bin/env node
/**
 * build-site.ts — assemble the GitHub Pages site into _site/ from the repo itself.
 *
 * Usage (from the repo root):
 *
 *   build-site.ts [--root DIR] [--out _site] [--source-base URL]
 *
 * Copies site/ (except its template), fills site/index.html's {{slots}} from
 * README.md (tagline, intro, flow diagram, lane bullets, Install, Use) and
 * from the skills' frontmatter + skills/families.json, and renders the skill
 * map to skill-map/index.html with scripts/skill-map.ts. Nothing on the site is
 * typed twice, so it can't drift from the repo: a README section the page
 * needs that has gone missing fails the build instead of shipping a gap.
 *
 * --source-base defaults to https://github.com/<repo>/blob/<ref>/, from
 * plugin.json's repository and $GITHUB_SHA (else "main").
 *
 * Prints {"out", "files", "skills"}. Exit codes: 0 built, 1 the README or
 * template lacks something the site needs, 2 bad usage.
 */

import { spawnSync } from "node:child_process";
import { cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve as absolute } from "node:path";
import { parseArgs } from "node:util";
import * as skillMap from "./skill-map.ts";
import * as visual from "./visual.ts";

/** The README or the template lacks something the site needs. */
export class BuildError extends Error {}

const { esc } = visual;

/** {'#': preamble under the H1, 'Install': body, ...} keyed by H2 title. */
function readmeSections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let key: string | null = null;
  let buf: string[] = [];
  let fenced = false;
  const close = () => { if (key !== null) out.set(key, buf.join("\n").trim()); };
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    if (!fenced && /^#{1,2}\s/.test(line)) {
      close();
      key = line.startsWith("# ") ? "#" : line.slice(3).trim();
      buf = [];
    } else {
      buf.push(line);
    }
  }
  close();
  return out;
}

/** The first section whose title starts with one of `names`. */
function need(sections: Map<string, string>, ...names: string[]): string {
  for (const n of names) {
    for (const [title, body] of sections) if (title.toLowerCase().startsWith(n.toLowerCase())) return body;
  }
  throw new BuildError(`README.md has no '${names[0]}' section; the site needs it`);
}

const FENCED = /```[^\n]*\n(.*?)\n```/gs;

/** -> [text before the first code fence, the code blocks, text after the first fence]. */
function splitBlocks(body: string): [before: string, blocks: string[], after: string] {
  const all = [...body.matchAll(FENCED)];
  const first = all[0];
  if (!first) return [body, [], ""];
  return [body.slice(0, first.index).trim(), all.map((m) => m[1]!), body.slice(first.index + first[0].length).trim()];
}

function gitRef(root: string): string {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 12);
  return (spawnSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: root, encoding: "utf8" }).stdout ?? "").trim() || "main";
}

function pluginInfo(root: string): { version: string; description: string; repo: string; repo_url: string } {
  let info: Record<string, unknown> = {};
  try {
    info = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
  } catch {
    // no plugin.json: the page shows version 0 and no repo link
  }
  const url = String(info.repository || info.homepage || "");
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url);
  return { version: String(info.version || "0"), description: String(info.description || ""), repo: m ? m[1]! : "", repo_url: m ? url : "" };
}

function skillCards(skills: skillMap.Skill[], group: string, title: string): string {
  const lane = group === skillMap.BOARD_RUNS;
  const cards = skills.filter((s) => s.group === group).map((s) =>
    `<div class="card${lane ? " lane" : ""}"><code class="cmd">${esc(lane ? s.name : `/factory:${s.name}`)}</code><p>${esc(s.blurb)}</p>${
      s.hint ? `<span class="hint">${esc(s.hint)}</span>` : ""}</div>`);
  return cards.length ? `<h3>${esc(title)}</h3><div class="cards">${cards.join("")}</div>` : "";
}

/** Every file under dir, as paths relative to it, in name order. */
function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile()).sort();
}

export function build(rootDir: string, outDir: string, sourceBase: string | null = null): { out: string; files: string[]; skills: number } {
  const root = absolute(rootDir), out = absolute(outDir);
  const site = join(root, "site");
  const template = join(site, "index.html");
  if (!statSync(template, { throwIfNoEntry: false })?.isFile()) throw new BuildError("site/index.html is missing");
  const sections = readmeSections(readFileSync(join(root, "README.md"), "utf8"));
  const info = pluginInfo(root);
  const ref = gitRef(root);
  const base = sourceBase ?? (info.repo ? `https://github.com/${info.repo}/blob/${ref}/` : null);

  const pre = need(sections, "#");
  const tag = /\*\*(.+?)\*\*/.exec(pre);
  if (!tag) throw new BuildError("README.md needs a **bold tagline** under the title");
  const [intro, blocks, after] = splitBlocks(pre.slice(tag.index + tag[0].length).trim());
  if (!blocks.length) throw new BuildError("README.md needs the board flow diagram (a code block) under the title");
  const install = need(sections, "Install");
  const [, useBlocks] = splitBlocks(need(sections, "Use"));
  if (!useBlocks.length) throw new BuildError("README.md 'Use' section needs a code block of commands");

  const fam = skillMap.loadFamilies(root);
  const skills = skillMap.readSkills(root, fam);
  const titles = new Map<string, string>((fam.groups ?? []).map((g: { id: string; title: string }) => [g.id, g.title]));
  const spec = skillMap.buildSpec(root);

  const slots: Record<string, string> = {
    tagline: esc(tag[1]),
    description: esc(info.description || tag[1]),
    intro: visual.md(intro.replace(/:\s*$/, ".")),
    flow: esc(blocks[0]),
    lanes: visual.md(after),
    install: visual.md(install),
    use: esc(useBlocks[0]),
    you_type: skillCards(skills, skillMap.YOU_TYPE, titles.get(skillMap.YOU_TYPE) || "You type"),
    board_runs: skillCards(skills, skillMap.BOARD_RUNS, titles.get(skillMap.BOARD_RUNS) || "The board runs"),
    counts: Object.entries(spec.meta as Record<string, string>).map(([k, v]) => `<span>${esc(v)} ${esc(k)}</span>`).join(""),
    version: esc(info.version),
    repo: esc(info.repo),
    repo_url: esc(info.repo_url || "#"),
    commit: esc(ref),
  };
  let page = readFileSync(template, "utf8");
  const missing = [...new Set([...page.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!))].filter((name) => !(name in slots)).sort();
  if (missing.length) throw new BuildError(`site/index.html uses unknown slots: ${missing.join(", ")}`);
  page = page.replace(/\{\{(\w+)\}\}/g, (_, name: string) => slots[name]!);

  rmSync(out, { recursive: true, force: true });
  // the template is filled in below; dotfiles and caches are not part of the site
  cpSync(site, out, { recursive: true, filter: (src) => src === site || !(basename(src) === "index.html" || basename(src).startsWith(".") || basename(src) === "__pycache__") });
  writeFileSync(join(out, "index.html"), page);
  spec.generated = `built from ${ref}`;
  visual.writePage(join(out, "skill-map", "index.html"), visual.renderPage(spec, base));
  writeFileSync(join(out, ".nojekyll"), "");
  return { out, files: filesUnder(out).map((f) => relative(out, join(out, f))), skills: skills.length };
}

export function main(argv: string[]): number {
  let opt;
  try {
    opt = parseArgs({ args: argv, options: { root: { type: "string" }, out: { type: "string" }, "source-base": { type: "string" } } }).values;
  } catch (e) {
    console.error(`build-site: ${(e as Error).message}`);
    return 2;
  }
  const root = opt.root ?? dirname(import.meta.dirname);
  try {
    console.log(JSON.stringify(build(root, opt.out || join(root, "_site"), opt["source-base"] ?? null), null, 2));
    return 0;
  } catch (e) {
    if (!(e instanceof BuildError) && !(e instanceof visual.VisualError)) throw e;
    console.error(e.message.startsWith("visual:") ? e.message : `build-site: ${e.message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
