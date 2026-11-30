#!/usr/bin/env node
/**
 * visual.ts — turn a JSON spec into one self-contained HTML page.
 *
 * Commands (run from the repo root):
 *
 *   visual.ts facts [--base REF]             recap spec skeleton for this branch (JSON)
 *   visual.ts scan <dir> [--max-nodes 60]    codebase-map spec for a directory (JSON)
 *   visual.ts render <spec.json> [--out FILE] [--source-base URL]
 *                                            write the page; prints {"out", "bytes"}
 *
 * The spec is gathered by Claude (or by facts/scan) and the page is rendered
 * from it deterministically: same spec, same bytes. Everything is inline (CSS,
 * SVG diagrams, a little JS) and nothing is fetched, so the page works offline
 * and can be published as-is. Untrusted text is always escaped.
 *
 * Spec shape (every field optional except kind and title):
 *
 *   kind        recap | plan | map
 *   title, subtitle, summary (light markdown), meta {label: value}
 *   highlights  [{title, detail}]
 *   diagrams    [{title, caption, columns: [titles], align: center|top, nodes, edges}]
 *               node {id, label, sub, kind, change, detail, source, col, row, w}
 *               edge {from, to, label, style}
 *               change: added | modified | removed | planned
 *   steps       [{title, detail, files}]       (plan; drawn as a flow when no diagram)
 *   commits     [{sha, subject, author}]
 *   files       [{path, status, added, removed, note}]
 *   risks       [{level: high|med|low, text}]
 *   tests       [{name, status: pass|fail|skip|unknown, cmd, detail}]
 *   questions   [{q, default}]
 *   sections    [{title, body}]
 *
 * source is "path", "path:12" or "path:12-20" (or a list of them). With
 * --source-base https://github.com/OWNER/REPO/blob/main/ each becomes a link,
 * ":12-20" mapping to "#L12-L20". Without it sources stay plain text.
 *
 * Default output: <repo>/.claude/factory/visual/<slug>.html.
 * Exit codes: 0 ok, 1 bad spec or git failure, 2 bad usage.
 */

import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, normalize, relative, resolve as absolute } from "node:path";
import { parseArgs } from "node:util";
import { pyRound, pyStr, truthy } from "./lib/py.ts";
import { escapeRegExp, head, isRecord, len } from "./lib/text.ts";

/** A bad spec or a failed git call: say why and exit 1. */
export class VisualError extends Error {}

// A spec is whatever JSON Claude gathered: read field by field, with defaults.
// biome-ignore lint/suspicious/noExplicitAny: loose JSON by design
type Json = any;
type Dict = Record<string, Json>;

const W = "\\p{L}\\p{N}_"; // letters and digits of any script, as Python's \w

// ---------------------------------------------------------------- text helpers

const str = (value: unknown): string => pyStr(value);
const or = (value: unknown, fallback: string): string => (truthy(value) ? str(value) : fallback);

/** HTML-escape, as html.escape(quote=True): & < > " and '. null prints nothing. */
export function esc(value: unknown): string {
  if (value === null || value === undefined) return "";
  return str(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" })[c]!);
}

export function slugify(value: unknown): string {
  return head(str(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""), 60) || "page";
}

function cssToken(value: unknown): string {
  return head(or(value, "").toLowerCase().replace(/[^a-z0-9-]/g, ""), 24);
}

const byCodePoint = (a: string, b: string): number => {
  const x = [...a], y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
};

/** JSON as json.dumps(sort_keys=True, ensure_ascii=False) writes it: ", " and ": " between parts. */
function sortedJson(data: Json): string {
  if (Array.isArray(data)) return `[${data.map(sortedJson).join(", ")}]`;
  if (isRecord(data)) return `{${Object.keys(data).sort(byCodePoint).map((k) => `${JSON.stringify(k)}: ${sortedJson(data[k])}`).join(", ")}}`;
  return JSON.stringify(data ?? null);
}

/** JSON that can sit inside <script> without ending it or opening a comment. */
function safeJson(data: Json): string {
  return sortedJson(data).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const BOLD = /\*\*([^*]+)\*\*/g;
const LINK = new RegExp(`\\[([^\\]]+)\\]\\((https?://[^)\\s]+|[${W}./#-]+)\\)`, "gu");

/** Escape first, then add code, bold and links (http(s) or relative only). */
export function inlineMd(text: unknown): string {
  return esc(text).replace(/`([^`]+)`/g, "<code>$1</code>").split(/(<code>.*?<\/code>)/)
    .map((part) => (part.startsWith("<code>") ? part : part.replace(BOLD, "<strong>$1</strong>").replace(LINK, '<a href="$2">$1</a>')))
    .join("");
}

const LIST_ITEM = /^\s*(?:[-*]|\d+\.)\s+/;
const fence = (line: string) => line.trimStart().startsWith("```");

/** Small markdown subset: paragraphs, - lists, 1. lists, ``` fences, | tables, ### headings. */
export function md(text: unknown): string {
  if (!truthy(text)) return "";
  const out: string[] = [];
  const lines = str(text).replaceAll("\r\n", "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (fence(line)) {
      let j = i + 1;
      while (j < lines.length && !fence(lines[j]!)) j++;
      out.push(`<pre><code>${esc(lines.slice(i + 1, j).join("\n"))}</code></pre>`);
      i = j + 1;
      continue;
    }
    const h = /^(#{1,6})\s+(.*)/.exec(line);
    if (h) {
      const level = Math.min(6, h[1]!.length + 1);
      out.push(`<h${level}>${inlineMd(h[2])}</h${level}>`);
      i++;
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      const rows: string[][] = [];
      for (; i < lines.length && lines[i]!.trimStart().startsWith("|"); i++) {
        const cells = lines[i]!.trim().replace(/^\|+|\|+$/g, "").split("|").map((c) => c.trim());
        if (!cells.filter(Boolean).every((c) => /^:?-+:?$/.test(c))) rows.push(cells); // not the |---| rule
      }
      const [first = [], ...body] = rows;
      out.push(`<div class="tablewrap"><table><thead><tr>${first.map((c) => `<th>${inlineMd(c)}</th>`).join("")}</tr></thead><tbody>${
        body.map((r) => `<tr>${r.map((c) => `<td>${inlineMd(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const tag = /^\s*\d+\./.test(line) ? "ol" : "ul";
      const items: string[] = [];
      for (; i < lines.length && lines[i]!.trim(); i++) {
        if (LIST_ITEM.test(lines[i]!)) items.push(lines[i]!.replace(LIST_ITEM, ""));
        else items[items.length - 1] += ` ${lines[i]!.trim()}`;
      }
      out.push(`<${tag}>${items.map((t) => `<li>${inlineMd(t)}</li>`).join("")}</${tag}>`);
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length && lines[i]!.trim() && !/^\s*(```|\||#{1,6}\s|[-*]\s|\d+\.\s)/.test(lines[i]!); i++) para.push(lines[i]!.trim());
    out.push(`<p>${inlineMd(para.join(" "))}</p>`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------- source links

/** Percent-encode a path as urllib.parse.quote does: "/" stays. */
function quotePath(path: string): string {
  return encodeURIComponent(path).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replaceAll("%2F", "/");
}

export function checkBase(base: string | null | undefined): string | null {
  if (!base) return null;
  if (!/^https?:\/\/[^\s"'<>]+$/.test(base)) throw new VisualError("visual: --source-base must be an http(s) URL");
  return `${base.replace(/\/+$/, "")}/`;
}

/** ("path:12-20", base) -> [text, href or null]. Lines map to GitHub anchors. */
export function sourceLink(source: unknown, base: string | null): [text: string, href: string | null] {
  const src = str(source).trim();
  if (/^https?:\/\//.test(src)) return [src, src];
  const m = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/.exec(src);
  const path = m?.[1] ?? "";
  if (!m || !base || !path || path.startsWith("/") || path.startsWith("~") || path.split("/").includes("..")) return [src, null];
  const anchor = m[2] ? `#L${m[2]}${m[3] ? `-L${m[3]}` : ""}` : "";
  return [src, base + quotePath(path.startsWith("./") ? path.replace(/^[./]+/, "") : path) + anchor];
}

function sourcesOf(node: Dict): unknown[] {
  const s = node.source;
  return truthy(s) ? (Array.isArray(s) ? s : [s]).filter(truthy) : [];
}

function commitBase(base: string | null): string | null {
  const m = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/blob\//.exec(base ?? "");
  return m ? `${m[1]}/commit/` : null;
}

// ---------------------------------------------------------------- diagram layout

const NODE_H = 40, NODE_H_SUB = 54, ROW_GAP = 18, PAD = 24, HEAD = 34;
const isNumber = (v: unknown): v is number | boolean => typeof v === "number" || typeof v === "boolean";
const has = (obj: Dict, key: string) => key in obj && obj[key] !== undefined;
/** A coordinate to one decimal, as Python's "%.1f". */
const f1 = (x: number): string => {
  const r = pyRound(x, 1);
  return r === 0 && (x < 0 || Object.is(x, -0)) ? "-0.0" : r.toFixed(1);
};
/** Text for a node's label or sub: missing prints nothing. */
const text = (obj: Dict, key: string): string => (has(obj, key) ? str(obj[key]) : "");

function nodeWidth(n: Dict): number {
  if (truthy(n.w)) return Math.trunc(Math.max(90, Math.min(360, Number(n.w))));
  const chars = Math.max(len(text(n, "label")), Math.trunc(len(text(n, "sub")) * 0.85));
  return Math.trunc(Math.max(120, Math.min(240, chars * 7.6 + 32)));
}

function clip(value: unknown, width: number, px = 7.4): string {
  const s = or(value, "");
  const n = Math.max(4, Math.trunc((width - 26) / px));
  return len(s) <= n ? s : `${head(s, n - 1)}…`;
}

type Box = [x: number, y: number, w: number, h: number];
export type Layout = {
  nodes: Dict[]; edges: Dict[]; place: Record<string, Box>; colX: Map<number, [x: number, width: number]>; keys: number[];
  width: number; height: number; titles: Json;
};

/**
 * Layered left-to-right layout. Columns from `col` or longest path (cycles ignored);
 * rows from `row` or a barycentre pass to keep edges short and mostly uncrossed.
 */
export function layout(dia: Dict): Layout {
  const byId = new Map<string, Dict>();
  for (const n of (dia.nodes ?? []) as Dict[]) {
    if (n.id !== null && n.id !== undefined && !byId.has(str(n.id))) byId.set(str(n.id), n);
  }
  const ids = [...byId.keys()];
  const nodes = [...byId.values()];
  const edges = ((dia.edges ?? []) as Dict[]).filter((e) => byId.has(str(e.from)) && byId.has(str(e.to)));
  const succ = new Map(ids.map((i): [string, string[]] => [i, []]));
  for (const e of edges) succ.get(str(e.from))!.push(str(e.to));

  // DFS in input order: drop back edges, collect a topological order
  const state = new Map<string, 1 | 2>();
  const order: string[] = [];
  const dag = new Map(ids.map((i): [string, string[]] => [i, []]));
  for (const start of ids) {
    if (state.has(start)) continue;
    const stack: Array<{ v: string; next: number }> = [{ v: start, next: 0 }];
    state.set(start, 1);
    while (stack.length) {
      const frame = stack.at(-1)!;
      const out = succ.get(frame.v)!;
      let descended = false;
      while (frame.next < out.length) {
        const w = out[frame.next++]!;
        if (state.get(w) === 1) continue; // back edge
        dag.get(frame.v)!.push(w);
        if (!state.has(w)) {
          state.set(w, 1);
          stack.push({ v: w, next: 0 });
        }
        descended = true;
        break;
      }
      if (!descended) {
        state.set(frame.v, 2);
        order.push(frame.v);
        stack.pop();
      }
    }
  }
  order.reverse();
  const preds = new Map(ids.map((i): [string, string[]] => [i, []]));
  for (const v of ids) for (const w of dag.get(v)!) preds.get(w)!.push(v);
  const col = new Map<string, number>();
  for (const v of order) {
    const set = byId.get(v)!.col;
    col.set(v, isNumber(set) ? Math.trunc(Number(set)) : Math.max(0, ...preds.get(v)!.filter((p) => col.has(p)).map((p) => col.get(p)! + 1)));
  }
  const nbr = new Map(ids.map((i): [string, Set<string>] => [i, new Set()]));
  for (const e of edges) {
    nbr.get(str(e.from))!.add(str(e.to));
    nbr.get(str(e.to))!.add(str(e.from));
  }
  // unconnected nodes without a set position go in a grid after the graph, not one tall column
  const loose = ids.filter((v) => !nbr.get(v)!.size && !isNumber(byId.get(v)!.col));
  const linked = ids.filter((v) => !loose.includes(v));
  if (edges.length && loose.length) {
    const first = linked.length ? Math.max(...linked.map((v) => col.get(v)!)) + 1 : 0;
    const counts = new Map<number, number>();
    for (const u of linked) counts.set(col.get(u)!, (counts.get(col.get(u)!) ?? 0) + 1);
    const per = Math.max(3, ...counts.values());
    loose.forEach((v, k) => col.set(v, first + Math.floor(k / per)));
  } else if (loose.length > 6) {
    const per = Math.max(3, Math.trunc(loose.length ** 0.5 + 0.99));
    loose.forEach((v, k) => col.set(v, Math.floor(k / per)));
  }
  const cols = new Map<number, string[]>();
  for (const v of ids) cols.set(col.get(v)!, [...(cols.get(col.get(v)!) ?? []), v]);
  const keys = [...cols.keys()].sort((a, b) => a - b);
  for (let pass = 0; pass < 2; pass++) {
    const pos = new Map<string, number>();
    for (const c of keys) cols.get(c)!.forEach((v, k) => pos.set(v, k));
    for (const c of keys) {
      const members = cols.get(c)!;
      const rank = members.some((v) => isNumber(byId.get(v)!.row))
        ? (v: string) => (has(byId.get(v)!, "row") ? Number(byId.get(v)!.row) : 1e6)
        : (v: string) => {
          const near = [...nbr.get(v)!].filter((u) => col.get(u) !== c).map((u) => pos.get(u)!);
          return near.length ? near.reduce((a, b) => a + b, 0) / near.length : members.indexOf(v);
        };
      const ranked = new Map(members.map((v): [string, number] => [v, rank(v)]));
      cols.set(c, [...members].sort((a, b) => ranked.get(a)! - ranked.get(b)! || members.indexOf(a) - members.indexOf(b)));
    }
  }
  const h = nodes.some((n) => truthy(n.sub)) ? NODE_H_SUB : NODE_H;
  const titles = truthy(dia.columns) ? dia.columns : [];
  const top = PAD + (truthy(titles) ? HEAD : 0);
  const tallest = Math.max(0, ...[...cols.values()].map((v) => v.length));
  const totalH = tallest * h + Math.max(0, tallest - 1) * ROW_GAP;
  const gap = edges.some((e) => truthy(e.label)) ? 120 : 80;
  let x = PAD;
  const place: Record<string, Box> = {};
  const colX = new Map<number, [number, number]>();
  for (const c of keys) {
    const members = cols.get(c)!;
    const width = Math.max(...members.map((v) => nodeWidth(byId.get(v)!)));
    const offset = dia.align === "top" ? 0 : (totalH - (members.length * h + (members.length - 1) * ROW_GAP)) / 2;
    colX.set(c, [x, width]);
    members.forEach((v, k) => { place[v] = [x, top + offset + k * (h + ROW_GAP), nodeWidth(byId.get(v)!), h]; });
    x += width + gap;
  }
  return {
    nodes, edges, place, colX, keys, titles,
    width: keys.length ? Math.trunc(x - gap + PAD) : 2 * PAD, height: Math.trunc(top + totalH + PAD),
  };
}

function edgePath([ax, ay, aw, ah]: Box, [bx, by, bw, bh]: Box): string {
  const y1 = ay + ah / 2, y2 = by + bh / 2;
  const curve = (...p: number[]) => `M${f1(p[0]!)} ${f1(p[1]!)}C${p.slice(2).map(f1).join(" ")}`;
  if (bx > ax + aw / 2) { // forward
    const x1 = ax + aw, d = Math.max(30, (bx - x1) / 2);
    return curve(x1, y1, x1 + d, y1, bx - d, y2, bx - 6, y2);
  }
  if (bx + bw < ax) { // backward: leave left, enter right
    const x2 = bx + bw, d = Math.max(30, (ax - x2) / 2);
    return curve(ax, y1, ax - d, y1, x2 + d, y2, x2 + 6, y2);
  }
  const x1 = ax + aw, x2 = bx + bw; // same column: bulge out to the right
  return curve(x1, y1, x1 + 46, y1, x2 + 46, y2, x2 + 6, y2);
}

const BADGE: Record<string, string> = { added: "NEW", modified: "CHANGED", removed: "REMOVED", planned: "PLANNED" };

function renderDiagram(dia: Dict, idx: number, base: string | null, details: Dict): string {
  const L = layout(dia);
  const { place, titles } = L;
  const parts = [
    `<svg class="dia" role="img" aria-label="${esc(or(dia.title, "diagram"))}" viewBox="0 0 ${L.width} ${L.height}" width="${L.width}" height="${L.height}" xmlns="http://www.w3.org/2000/svg">`,
    `<defs><marker id="ah${idx}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="ahead"/></marker></defs>`,
  ];
  for (const c of L.keys) {
    const title = Array.isArray(titles) ? (c >= 0 && c < titles.length ? titles[c] : null) : isRecord(titles) ? titles[String(c)] : null;
    if (truthy(title)) {
      const [x, w] = L.colX.get(c)!;
      parts.push(`<text class="colh" x="${f1(x)}" y="${PAD + 12}">${esc(clip(title, w + 60, 7))}</text>`);
    }
  }
  const labels: string[] = [];
  for (const e of L.edges) {
    const a = str(e.from), b = str(e.to);
    const style = cssToken(e.style);
    parts.push(`<path class="edge${style ? ` s-${style}` : ""}" data-from="${esc(a)}" data-to="${esc(b)}" d="${edgePath(place[a]!, place[b]!)}" marker-end="url(#ah${idx})"/>`);
    const [ax, ay, aw, ah] = place[a]!;
    const [bx, by, bw] = place[b]!;
    if (truthy(e.label) && Math.abs(ax - bx) > 1) { // same-column labels collide with boxes; the panel has them
      const mx = bx > ax ? (ax + aw + bx) / 2 : (ax + bx + bw) / 2 + 30;
      labels.push(`<text class="elabel" data-from="${esc(a)}" data-to="${esc(b)}" x="${f1(mx)}" y="${f1((ay + by + ah) / 2 - 4)}">${esc(clip(e.label, 140, 6.4))}</text>`);
    }
  }
  parts.push(...labels);
  const edgeText = (e: Dict) => or(e.label, "");
  for (const n of L.nodes) {
    const nid = str(n.id);
    const [x, y, w, h] = place[nid]!;
    const kind = cssToken(n.kind), change = cssToken(n.change);
    const label = or(n.label, nid);
    const sub = truthy(n.sub) ? n.sub : null;
    const g = [
      `<g class="node${kind ? ` k-${kind}` : ""}${change ? ` c-${change}` : ""}" data-id="${esc(nid)}" data-dia="${idx}" tabindex="0" role="button" aria-label="${esc(label)}" transform="translate(${f1(x)} ${f1(y)})">`,
      `<title>${esc(label + (sub !== null ? ` — ${str(sub)}` : ""))}</title>`,
      `<rect class="box" width="${w}" height="${h}" rx="3"/>`,
      `<rect class="strip" width="5" height="${h}"/>`,
      `<text class="lbl" x="14" y="${sub !== null ? 24 : Math.trunc(h / 2 + 5)}">${esc(clip(label, w, 7.6))}</text>`,
    ];
    if (sub !== null) g.push(`<text class="sub" x="14" y="42">${esc(clip(sub, w, 6.4))}</text>`);
    if (change in BADGE) g.push(`<text class="badge" x="${w}" y="-5" text-anchor="end">${BADGE[change]}</text>`);
    g.push("</g>");
    parts.push(g.join(""));
    details[`${idx}:${nid}`] = {
      label, sub: or(sub, ""), kind: or(n.kind, ""), change: or(n.change, ""), detail: or(n.detail, ""),
      sources: sourcesOf(n).map((s) => {
        const [shown, href] = sourceLink(s, base);
        return { text: shown, href };
      }),
      out: L.edges.filter((e) => str(e.from) === nid).map((e) => [str(e.to), edgeText(e)]),
      in: L.edges.filter((e) => str(e.to) === nid).map((e) => [str(e.from), edgeText(e)]),
      names: {},
    };
  }
  const names = new Map(L.nodes.map((n): [string, string] => [str(n.id), or(n.label, str(n.id))]));
  for (const [key, d] of Object.entries(details)) {
    if (key.startsWith(`${idx}:`)) d.names = Object.fromEntries([...d.out, ...d.in].map(([i]: [string]) => [i, names.get(i)]));
  }
  parts.push("</svg>");
  const kinds = [...new Set(L.nodes.map((n) => or(n.kind, "")).filter(Boolean))];
  const legend = kinds.map((k) => `<span class="lg k-${cssToken(k)}"><i></i>${esc(k)}</span>`).join("");
  return `<figure class="diagram">${truthy(dia.title) ? `<h3>${esc(dia.title)}</h3>` : ""}<div class="canvas" tabindex="-1">${parts.join("")}</div>`
    + `<figcaption>${truthy(dia.caption) ? inlineMd(dia.caption) : ""}<span class="legend">${legend}</span>`
    + '<button type="button" class="fit" aria-pressed="false">Fit to width</button></figcaption></figure>';
}

// ---------------------------------------------------------------- page

const asset = (name: string): string => readFileSync(join(import.meta.dirname, "assets", name), "utf8").trim();
const KICKER: Record<string, string> = { recap: "Recap", plan: "Plan", map: "Codebase map", skillmap: "Skill map" };

function linkOrCode(path: unknown, base: string | null): string {
  const [shown, href] = sourceLink(path, base);
  return href ? `<a href="${esc(href)}">${esc(shown)}</a>` : esc(shown);
}

const section = (title: string, inner: string): string => `<section class=""><div class="wrap"><h2>${esc(title)}</h2>${inner}</div></section>`;
const list = (value: unknown): Dict[] => (Array.isArray(value) ? value : []);
/** A field's text for markdown: missing prints nothing. */
const field = (obj: Dict, key: string): unknown => (has(obj, key) ? obj[key] : "");

function flowFromSteps(steps: Dict[]): Dict {
  const nodes = steps.map((s, i) => {
    const files: unknown[] = truthy(s.files) ? s.files : [];
    return {
      id: `step-${i + 1}`, label: `${i + 1}. ${text(s, "title")}`, kind: "step",
      sub: files.length ? `${files.length} file${files.length === 1 ? "" : "s"}` : "", detail: field(s, "detail"), source: files,
    };
  });
  const edges = steps.slice(1).map((_, i) => ({ from: `step-${i + 1}`, to: `step-${i + 2}` }));
  return { title: "Flow", nodes, edges };
}

export function renderPage(spec: unknown, sourceBase: string | null = null): string {
  const base = checkBase(sourceBase);
  if (!isRecord(spec) || !truthy(spec.title)) throw new VisualError("visual: spec needs at least a title");
  const s: Dict = spec;
  const kind = or(s.kind, "recap");
  const out: string[] = [];
  const meta = Object.entries(isRecord(s.meta) ? s.meta : {}).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("");
  out.push(`<header class="hero"><div class="wrap"><p class="kicker">${esc(or(s.kicker, KICKER[kind] ?? kind))}</p><h1>${esc(s.title)}</h1>${
    truthy(s.subtitle) ? `<p class="subtitle">${esc(s.subtitle)}</p>` : ""}${meta ? `<dl class="meta">${meta}</dl>` : ""}</div></header>`);
  out.push("<main>");
  if (truthy(s.summary)) out.push(section("Summary", `<div class="prose">${md(s.summary)}</div>`));
  let diagrams = list(s.diagrams);
  if (kind === "plan" && !diagrams.length && truthy(s.steps)) diagrams = [flowFromSteps(s.steps)];
  const details: Dict = {};
  if (diagrams.length) {
    const figs = diagrams.map((d, i) => renderDiagram(d, i, base, details)).join("");
    out.push(section(diagrams.length === 1 ? "Diagram" : "Diagrams", `${figs}<p class="muted">Click or tab to a box for details and source links.</p>`));
  }
  if (truthy(s.highlights)) {
    out.push(section("Highlights", `<div class="cards">${list(s.highlights).map((h) =>
      `<div class="card"><h3>${esc(h.title)}</h3><p>${inlineMd(field(h, "detail"))}</p></div>`).join("")}</div>`));
  }
  if (truthy(s.steps)) {
    const items = list(s.steps).map((step) => {
      const files = (truthy(step.files) ? (step.files as unknown[]) : []).map((f) => linkOrCode(f, base)).join(", ");
      return `<li><strong>${esc(step.title)}</strong>${truthy(step.detail) ? `<br>${inlineMd(step.detail)}` : ""}${files ? `<br><span class="muted">${files}</span>` : ""}</li>`;
    });
    out.push(section("Steps", `<ol class="list">${items.join("")}</ol>`));
  }
  if (truthy(s.commits)) {
    const cb = commitBase(base);
    const rows = list(s.commits).map((c) => {
      const sha = head(text(c, "sha"), 12);
      const shown = cb && /^[0-9a-f]{4,40}$/.test(sha) ? `<a href="${esc(cb + quotePath(sha))}"><code>${esc(sha)}</code></a>` : `<code>${esc(sha)}</code>`;
      return `<li class="commit">${shown} ${esc(c.subject)}${truthy(c.author) ? ` <span class="muted">— ${esc(c.author)}</span>` : ""}</li>`;
    });
    out.push(section(`Commits (${list(s.commits).length})`, `<ul class="list">${rows.join("")}</ul>`));
  }
  if (truthy(s.files)) {
    let added = 0, removed = 0;
    const whole = (v: unknown): number => (Number.isInteger(v) ? (v as number) : typeof v === "boolean" ? Number(v) : 0);
    const rows = list(s.files).map((f) => {
      const st = head(cssToken(or(f.status, "m")), 1) || "m";
      const a = f.added ?? null, r = f.removed ?? null;
      added += whole(a);
      removed += whole(r);
      const num = a !== null || r !== null ? `<span class="plus">+${esc(a)}</span> <span class="minus">−${esc(r)}</span>` : "";
      return `<tr><td><span class="st st-${st}">${esc(st.toUpperCase())}</span></td><td class="path">${linkOrCode(field(f, "path"), base)}${
        truthy(f.note) ? `<br><span class="muted">${inlineMd(f.note)}</span>` : ""}</td><td class="num">${num}</td></tr>`;
    });
    const total = `<p class="muted num">${list(s.files).length} files · <span class="plus">+${added}</span> <span class="minus">−${removed}</span></p>`;
    out.push(section("Files", `${total}<div class="tablewrap"><table><thead><tr><th>St</th><th>Path</th><th>Lines</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`));
  }
  if (truthy(s.risks)) {
    out.push(section("Risks", `<ul class="list">${list(s.risks).map((r) =>
      `<li><span class="st lvl-${cssToken(or(r.level, "med"))}">${esc(or(r.level, "med").toUpperCase())}</span> ${inlineMd(field(r, "text"))}</li>`).join("")}</ul>`));
  }
  if (truthy(s.tests)) {
    const rows = list(s.tests).map((t) => {
      const st = cssToken(or(t.status, "unknown"));
      return `<tr><td><span class="st st-${st}">${esc(st.toUpperCase())}</span></td><td>${esc(t.name)}${truthy(t.cmd) ? `<br><code>${esc(t.cmd)}</code>` : ""}${
        truthy(t.detail) ? `<br><span class="muted">${inlineMd(t.detail)}</span>` : ""}</td></tr>`;
    });
    out.push(section("Tests", `<div class="tablewrap"><table><tbody>${rows.join("")}</tbody></table></div>`));
  }
  if (truthy(s.questions)) {
    out.push(section("Open questions", `<ol class="list">${list(s.questions).map((q) =>
      `<li>${inlineMd(field(q, "q"))}${truthy(q.default) ? `<br><span class="muted">Default: ${inlineMd(q.default)}</span>` : ""}</li>`).join("")}</ol>`));
  }
  for (const extra of list(s.sections)) out.push(section(or(extra.title, "Notes"), `<div class="prose">${md(field(extra, "body"))}</div>`));
  out.push("</main>");
  out.push(`<footer><div class="wrap">factory /visual${truthy(s.generated) ? ` · ${esc(s.generated)}` : ""}</div></footer>`);
  out.push('<aside class="panel" id="panel" hidden aria-live="polite"><button type="button" class="close" aria-label="Close">×</button><div class="body"></div></aside>');
  return '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
    + `<meta name="color-scheme" content="light dark">\n<title>${esc(s.title)}</title>\n<style>${asset("visual.css")}</style>\n</head>\n<body>\n${out.join("\n")}\n`
    + `<script type="application/json" id="factory-data">${safeJson(details)}</script>\n<script>${asset("visual.js")}</script>\n</body>\n</html>\n`;
}

// ---------------------------------------------------------------- git facts (recap)

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status) throw new VisualError((r.stderr ?? "").trim() || `git ${args.join(" ")} failed`);
  return r.stdout;
}

const gitLines = (cwd: string, ...args: string[]): string[] => git(cwd, ...args).split("\n").filter((l, i, all) => l !== "" || i < all.length - 1);

export function repoRoot(start = "."): string {
  try {
    return git(start, "rev-parse", "--show-toplevel").trim();
  } catch {
    return absolute(start);
  }
}

function factoryConfig(root: string): Dict {
  try {
    const data: unknown = JSON.parse(readFileSync(process.env.FACTORY_CONFIG || join(root, ".claude", "factory.json"), "utf8"));
    return isRecord(data) ? data : {};
  } catch {
    return {};
  }
}

function defaultBase(root: string): string {
  const configured = factoryConfig(root).base_branch;
  for (const name of [...(truthy(configured) ? [str(configured)] : []), "main", "master"]) {
    for (const ref of [`origin/${name}`, name]) {
      if (spawnSync("git", ["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd: root }).status === 0) return ref;
    }
  }
  return "HEAD";
}

function moduleOf(path: string): string {
  const parts = path.split("/");
  if (parts.length === 1) return "(root)";
  const grouped = ["skills", "packages", "apps", "services", "src", "lib", "cmd", "internal"];
  return grouped.includes(parts[0]!) && parts.length > 2 ? parts.slice(0, 2).join("/") : parts[0]!;
}

const SENSITIVE: Array<[RegExp, string, string]> = [
  [/(^|\/)\.github\/workflows\//i, "high", "CI/CD workflow changed; check permissions and secrets use"],
  [/(auth|login|session|token|secret|credential|password|permission|iam|rbac)/i, "high", "touches auth or secrets"],
  [/(migrat|schema\.(sql|prisma)|\.sql$)/i, "high", "database migration or schema"],
  [/(payment|billing|stripe|invoice)/i, "high", "payments or billing"],
  [/(\.tf$|terraform|helm|k8s|kustomiz|dockerfile)/i, "med", "infrastructure or deploy config"],
  [/(package-lock\.json|yarn\.lock|pnpm-lock|poetry\.lock|requirements.*\.txt|go\.sum|Gemfile\.lock)$/i, "med", "dependency versions changed"],
];

type FileFact = { path: string; status: string; added: number | null; removed: number | null; note?: string };

function riskHints(files: FileFact[]): Dict[] {
  const hints: Dict[] = [];
  const quoted = (paths: string[]) => paths.slice(0, 5).map((p) => `\`${p}\``).join(", ");
  for (const [rx, level, why] of SENSITIVE) {
    const hit = files.map((f) => f.path).filter((p) => rx.test(p));
    if (hit.length) hints.push({ level, text: `${why}: ${quoted(hit)}${hit.length > 5 ? ` (+${hit.length - 5} more)` : ""}` });
  }
  const code = files.some((f) => /\.(py|sh|js|ts|tsx|jsx|go|rb|rs|java|kt|dart|swift)$/.test(f.path));
  const tests = files.some((f) => /(^|\/)(tests?|__tests__|spec)\/|_test\.|\.test\.|\.spec\.|test_/.test(f.path));
  if (code && !tests) hints.push({ level: "med", text: "code changed but no test files touched" });
  const big = files.filter((f) => (f.removed || 0) >= 200);
  if (big.length) hints.push({ level: "low", text: `large deletions in ${quoted(big.map((f) => f.path))}` });
  return hints;
}

export function recapFacts(root: string, wanted?: string | null): Dict {
  const base = wanted || defaultBase(root);
  const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD").trim();
  const mb = (base !== "HEAD" ? git(root, "merge-base", base, "HEAD") : git(root, "rev-parse", "HEAD")).trim();
  const commits = gitLines(root, "log", "--no-merges", "--format=%h%x09%s%x09%an", `${mb}..HEAD`).map((line) => {
    const [sha = "", subject = "", author = ""] = line.split("\t");
    return { sha, subject, author };
  });
  const stats = new Map<string, [number | null, number | null]>();
  const count = (n: string) => (/^\d+$/.test(n) ? Number(n) : null);
  for (const line of gitLines(root, "diff", "--numstat", "-M", mb)) {
    const [a = "", r = "", ...rest] = line.split("\t");
    let path = rest.join("\t");
    if (path.includes(" => ")) path = path.replace(/\{([^{}]*) => ([^{}]*)\}/g, "$2").replaceAll("//", "/").split(" => ").at(-1)!;
    stats.set(path, [count(a), count(r)]);
  }
  const files: FileFact[] = gitLines(root, "diff", "--name-status", "-M", mb).map((line) => {
    const cols = line.split("\t");
    const path = cols.at(-1)!;
    const [added, removed] = stats.get(path) ?? [null, null];
    return { path, status: head(cols[0]!, 1), added, removed };
  });
  for (const path of gitLines(root, "ls-files", "--others", "--exclude-standard")) {
    let lines: number | null = null;
    try {
      lines = readFileSync(join(root, path)).filter((byte) => byte === 10).length;
    } catch {
      // unreadable: listed without a line count
    }
    files.push({ path, status: "A", added: lines, removed: 0, note: "untracked" });
  }
  files.sort((a, b) => byCodePoint(a.path, b.path));
  const mods = new Map<string, FileFact[]>();
  for (const f of files) mods.set(moduleOf(f.path), [...(mods.get(moduleOf(f.path)) ?? []), f]);
  const nodes = [...mods].sort(([a], [b]) => byCodePoint(a, b)).map(([m, fs]) => {
    const statuses = new Set(fs.map((f) => f.status));
    const only = (st: string) => statuses.size === 1 && statuses.has(st);
    const sum = (key: "added" | "removed") => fs.reduce((n, f) => n + (f[key] || 0), 0);
    return {
      id: m, label: m, sub: `${fs.length} file${fs.length === 1 ? "" : "s"} · +${sum("added")} −${sum("removed")}`, kind: "module",
      change: only("A") ? "added" : only("D") ? "removed" : "modified", detail: fs.map((f) => f.path).join("\n\n"),
      source: fs.filter((f) => f.status !== "D").map((f) => f.path).slice(0, 12),
    };
  });
  const live = files.filter((f) => f.status !== "D").map((f) => f.path);
  const edges: Dict[] = [];
  const seen = new Set<string>();
  for (const [a, b] of importGraph(root, live.map((p) => join(root, p)), root)) {
    const ma = moduleOf(a), mb2 = moduleOf(b);
    if (ma !== mb2 && mods.has(ma) && mods.has(mb2) && !seen.has(`${ma}\0${mb2}`)) {
      seen.add(`${ma}\0${mb2}`);
      edges.push({ from: ma, to: mb2, label: "imports" });
    }
  }
  const verify = factoryConfig(root).verify_commands;
  const dirty = Boolean(git(root, "status", "--porcelain").trim());
  return {
    kind: "recap", title: `Recap: ${branch}`, subtitle: "",
    meta: { branch, base, "merge-base": head(mb, 12), commits: String(commits.length), uncommitted: dirty ? "yes" : "no" },
    summary: "", commits, files,
    diagrams: nodes.length ? [{ title: "Touched modules", caption: "Modules changed on this branch; arrows are imports between them.", nodes, edges }] : [],
    risks: riskHints(files),
    tests: (Array.isArray(verify) ? verify : []).map((c) => ({ name: c, cmd: c, status: "unknown" })),
    slug: `recap-${slugify(branch)}`,
  };
}

// ---------------------------------------------------------------- codebase scan (map)

export const CODE_EXT: Record<string, string> = {
  ".py": "python", ".sh": "shell", ".bash": "shell", ".js": "javascript", ".mjs": "javascript",
  ".cjs": "javascript", ".jsx": "javascript", ".ts": "typescript", ".tsx": "typescript",
};
const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build", "_site", ".next", "coverage",
  ".claude", ".mypy_cache", ".pytest_cache", "vendor", "target"]);
const JS_EXT = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"];

/** Code files under `top`, directories first-to-last in name order; hidden and build directories are skipped. */
function codeFiles(top: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    const dirs: string[] = [];
    for (const name of names) {
      const path = join(dir, name);
      if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
        // a linked directory is listed but not entered, so a loop of links cannot hang the scan
        if (!SKIP_DIRS.has(name) && !name.startsWith(".") && !lstatSync(path).isSymbolicLink()) dirs.push(path);
      } else if (extname(name) in CODE_EXT || (!extname(name) && shebang(path))) {
        out.push(path);
      }
    }
    dirs.forEach(walk);
  };
  walk(top);
  return out;
}

/** True when the file starts with "#!". */
export function shebang(path: string): boolean {
  try {
    const fd = openSync(path, "r");
    try {
      const two = Buffer.alloc(2);
      return readSync(fd, two, 0, 2, 0) === 2 && two.toString("latin1") === "#!";
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export function langOf(path: string, content = ""): string {
  const known = CODE_EXT[extname(path)];
  if (known) return known;
  const first = content.split("\n", 1)[0]!;
  return first.includes("python") ? "python" : first.includes("node") ? "javascript" : "shell";
}

/** First docstring or header comment line, minus the 'name — ' prefix. */
export function describe(content: string, lang: string): string {
  let line = "";
  if (lang === "python") {
    line = /^(?:#[^\n]*\n|\s*\n)*\s*(?:"""|''')\s*(.+)/.exec(content)?.[1] ?? "";
  } else {
    for (const raw of content.split("\n").slice(0, 15)) {
      const s = raw.trim();
      if (s.startsWith("#!") || !s) continue;
      if (!["#", "//", "*", "/*"].some((mark) => s.startsWith(mark))) break;
      line = s.replace(/^[#/* ]+/, "").trim();
      if (line) break;
    }
  }
  return line.replace(/("""|''').*/, "").trim().replace(new RegExp(`^[${W}.-]+\\s+[—-]+\\s+`, "u"), "");
}

function resolveJs(baseDir: string, spec: string, known: Set<string>): string | null {
  const p = normalize(join(baseDir, spec));
  return [p, ...JS_EXT.map((e) => p + e), ...JS_EXT.map((e) => join(p, `index${e}`))].find((c) => known.has(c)) ?? null;
}

function resolvePy(fdir: string, mod: string, level: number, roots: string[], known: Set<string>): string | null {
  const rel = mod.replaceAll(".", "/");
  const bases = level === 0 ? [fdir, ...roots] : [normalize(join(fdir, ...Array(level - 1).fill("..")))];
  for (const b of bases) {
    const p = rel ? join(b, rel) : b;
    const hit = [`${p}.py`, join(p, "__init__.py")].find((c) => known.has(c));
    if (hit) return hit;
  }
  return null;
}

/**
 * [from, to] pairs between files, relative to relTo. Python imports, JS/TS relative
 * imports, and sibling scripts named in code (board.sh, jev.ts).
 */
export function importGraph(top: string, files: string[], relTo: string): Array<[string, string]> {
  const known = new Set(codeFiles(top).map((f) => absolute(f)));
  const byDir = new Map<string, string[]>();
  for (const k of [...known].sort()) byDir.set(dirname(k), [...(byDir.get(dirname(k)) ?? []), k]);
  const roots = [absolute(top)];
  const pairs: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const given of files) {
    const f = absolute(given);
    if (!known.has(f)) continue;
    const content = read(f);
    const lang = langOf(f, content);
    const fdir = dirname(f);
    const targets: Array<string | null> = [];
    if (lang === "python") {
      for (const m of content.matchAll(new RegExp(`^\\s*from\\s+(\\.*)([${W}.]*)\\s+import\\s+\\(?\\s*([${W}, \\n]*)`, "gmu"))) {
        const level = m[1]!.length, mod = m[2]!;
        const hit = resolvePy(fdir, mod, level, roots, known);
        if (hit?.endsWith("__init__.py") && level) {
          for (const name of m[3]!.split(",")) targets.push(resolvePy(fdir, (mod ? `${mod}.` : "") + name.trim(), level, roots, known) ?? hit);
        } else {
          targets.push(hit);
        }
      }
      for (const m of content.matchAll(new RegExp(`^\\s*import\\s+([${W}., ]+)`, "gmu"))) {
        for (const mod of m[1]!.split(",")) targets.push(resolvePy(fdir, mod.trim().split(" ")[0]!, 0, roots, known));
      }
    }
    if (lang === "javascript" || lang === "typescript") {
      for (const m of content.matchAll(/(?:from\s+|import\s*\(?\s*|require\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) targets.push(resolveJs(fdir, m[1]!, known));
    }
    const code = content.split("\n").filter((ln) => !/^\s*(#|\/\/)/.test(ln)).join("\n");
    for (const path of byDir.get(fdir) ?? []) {
      const name = escapeRegExp(basename(path));
      // a real call, not a mention: a quoted file name ("board.sh", '/jev.ts') in Python/JS,
      // or a path ending in the name ($here/jev.ts, ./board.sh) in shell
      const rx = lang !== "shell" ? new RegExp(`["'](?:[^"'\\s]*/)?${name}["']`, "u") : new RegExp(`(?:\\$\\{?[${W}]+\\}?|\\)|\\.)/${name}(?![${W}-])`, "u");
      if (path !== f && rx.test(code)) targets.push(path);
    }
    for (const t of targets) {
      const pair: [string, string] = [relative(relTo, f), t ? relative(relTo, t) : ""];
      if (t && t !== f && !seen.has(pair.join("\0"))) {
        seen.add(pair.join("\0"));
        pairs.push(pair);
      }
    }
  }
  return pairs;
}

export function scan(target: string, root: string, maxNodes = 60): Dict {
  const top = absolute(target);
  const files = codeFiles(top);
  const rel = (p: string) => relative(root, p) || ".";
  const pairs = importGraph(top, files, root);
  let nodes: Dict[] = [];
  let edges: Dict[] = [];
  if (files.length <= maxNodes) {
    nodes = files.map((f) => {
      const content = read(f);
      const lang = langOf(f, content);
      const lines = content.split("\n").length - 1 || 1;
      const dir = dirname(relative(top, f));
      return {
        id: rel(f), label: basename(f), sub: `${dir !== "." ? `${dir}/ · ` : ""}${lines} lines`, kind: lang, detail: describe(content, lang),
        source: `${rel(f)}:1-${lines}`,
      };
    });
    edges = pairs.map(([from, to]) => ({ from, to }));
  } else { // too many files: one node per directory
    const groups = new Map<string, string[]>();
    for (const f of files) {
      const dir = dirname(relative(top, f));
      const g = dir === "." ? "." : dir.split("/")[0]!;
      groups.set(g, [...(groups.get(g) ?? []), f]);
    }
    const groupOf = new Map([...groups].flatMap(([g, fs]) => fs.map((f): [string, string] => [rel(f), g])));
    nodes = [...groups].sort(([a], [b]) => byCodePoint(a, b)).map(([g, fs]) => ({
      id: g, label: g !== "." ? g : basename(top) || ".",
      sub: `${fs.length} files · ${[...new Set(fs.map((f) => langOf(f)))].sort().join("/")}`, kind: "module",
      detail: fs.slice(0, 30).map(rel).join("\n\n") + (fs.length > 30 ? "\n\n…" : ""), source: g !== "." ? rel(join(top, g)) : rel(top),
    }));
    const seen = new Set<string>();
    for (const [a, b] of pairs) {
      const ga = groupOf.get(a), gb = groupOf.get(b);
      if (ga && gb && ga !== gb && !seen.has(`${ga}\0${gb}`)) {
        seen.add(`${ga}\0${gb}`);
        edges.push({ from: ga, to: gb });
      }
    }
  }
  const name = rel(top) !== "." ? rel(top) : basename(root);
  return {
    kind: "map", title: `Map of ${name}`, subtitle: "", summary: "",
    meta: { path: rel(top), files: String(files.length), edges: String(edges.length) },
    diagrams: [{ title: "Modules and imports", caption: "Arrows point from a file to what it imports or runs.", nodes, edges }],
    highlights: [], slug: `map-${slugify(name)}`,
  };
}

// ---------------------------------------------------------------- CLI

export function defaultOut(root: string, spec: Dict): string {
  return join(root, ".claude", "factory", "visual", `${slugify(truthy(spec.slug) ? spec.slug : has(spec, "title") ? spec.title : "page")}.html`);
}

/** Write the page, making its folder; returns the size in bytes. */
export function writePage(path: string, page: string): number {
  mkdirSync(dirname(absolute(path)), { recursive: true });
  const data = Buffer.from(page, "utf8");
  writeFileSync(path, data);
  return data.length;
}

class Usage extends Error {}

function run(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: { base: { type: "string" }, "max-nodes": { type: "string", default: "60" }, out: { type: "string" }, "source-base": { type: "string" } },
    });
  } catch (e) {
    throw new Usage((e as Error).message);
  }
  const [cmd, arg, ...extra] = parsed.positionals;
  const opt = parsed.values;
  if (extra.length) throw new Usage(`unexpected argument: ${extra[0]}`);
  const root = repoRoot();
  if (cmd === "facts") {
    if (arg) throw new Usage(`unexpected argument: ${arg}`);
    console.log(JSON.stringify(recapFacts(root, opt.base), null, 2));
    return 0;
  }
  if (cmd === "scan") {
    if (!arg) throw new Usage("scan needs a directory");
    if (!/^-?\d+$/.test(opt["max-nodes"])) throw new Usage("--max-nodes must be a whole number");
    if (!statSync(arg, { throwIfNoEntry: false })?.isDirectory()) throw new VisualError(`visual: not a directory: ${arg}`);
    console.log(JSON.stringify(scan(arg, root, Number(opt["max-nodes"])), null, 2));
    return 0;
  }
  if (cmd !== "render") throw new Usage(`unknown command: ${cmd ?? "(none)"} (facts, scan, render)`);
  if (!arg) throw new Usage("render needs a spec file, or - for stdin");
  const spec: Json = JSON.parse(readFileSync(arg === "-" ? 0 : arg, "utf8"));
  const page = renderPage(spec, opt["source-base"] ?? null);
  const out = opt.out || defaultOut(root, spec);
  console.log(JSON.stringify({ out, bytes: writePage(out, page) }));
  return 0;
}

export function main(argv: string[]): number {
  try {
    return run(argv);
  } catch (e) {
    if (e instanceof Usage) {
      console.error(`visual: ${e.message}`);
      return 2;
    }
    if (e instanceof VisualError) {
      console.error(e.message.startsWith("visual:") ? e.message : `visual: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
