// Values written the way the Python scripts wrote them. Fingerprints, card
// bodies and log lines made before the port must still match what is made
// after it, so these small differences between the two languages are pinned.

import { createHash } from "node:crypto";

/** A value as Python's str() prints it inside text: None, True, False. */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  return String(value);
}

/** Python's truthiness: "", 0, null, [] and {} are all false. */
export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object" && value !== null) return Object.keys(value).length > 0;
  return Boolean(value);
}

/**
 * Round to `digits` decimals as Python's round() does: by the exact value of
 * the number, and to the even neighbour on an exact tie. 0.955 is stored as
 * 0.95499999..., so it rounds to 0.95 at two places, and 0.0625 to 0.062 at three.
 */
export function pyRound(x: number, digits: number): number {
  if (!Number.isFinite(x) || x === 0) return x;
  // x is exactly mantissa * 2^exponent; do the scaling in whole numbers.
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, Math.abs(x));
  const raw = bits.getBigUint64(0);
  const biased = Number(raw >> 52n);
  const mantissa = (raw & ((1n << 52n) - 1n)) | (biased ? 1n << 52n : 0n);
  const exponent = (biased || 1) - 1075;
  const scaled = mantissa * 10n ** BigInt(digits);
  let whole: bigint;
  if (exponent >= 0) {
    whole = scaled << BigInt(exponent);
  } else {
    const unit = 1n << BigInt(-exponent);
    const rest = scaled % unit;
    whole = scaled / unit;
    if (rest * 2n > unit || (rest * 2n === unit && whole % 2n === 1n)) whole += 1n;
  }
  return (Math.sign(x) * Number(whole)) / 10 ** digits;
}

/** 12345.6 -> "12,345", as f"{int(n):,}"; anything that is not a whole number of things -> str(n or "?"). */
export function thousands(n: unknown): string {
  let whole: number | null = null;
  if (typeof n === "number" && Number.isFinite(n)) whole = Math.trunc(n);
  else if (typeof n === "boolean") whole = Number(n);
  else if (typeof n === "string" && /^\s*[+-]?\d+\s*$/.test(n)) whole = Number(n);
  if (whole === null) return truthy(n) ? pyStr(n) : "?";
  return whole.toLocaleString("en-US");
}

/** The first 12 hex digits of the SHA-1 of the parts, joined as Python joined them. */
export function shortHash(...parts: unknown[]): string {
  return createHash("sha1").update(parts.map(pyStr).join("\x1f")).digest("hex").slice(0, 12);
}

/** Percent-encode as urllib.parse.quote(text, safe=""): only letters, digits and _.-~ stay. */
export function quote(text: unknown): string {
  return encodeURIComponent(pyStr(text)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** A query string as urllib.parse.urlencode builds it: quote(), with a space as "+". */
export function urlencode(params: Record<string, unknown>): string {
  return Object.entries(params).map(([k, v]) => `${quote(k).replaceAll("%20", "+")}=${quote(v).replaceAll("%20", "+")}`).join("&");
}

// Schemes urllib treats as having a host part.
const USES_NETLOC = new Set(["ftp", "http", "gopher", "nntp", "telnet", "imap", "wais", "file", "mms", "https", "shttp", "snews",
  "prospero", "rtsp", "rtsps", "rtspu", "rsync", "svn", "svn+ssh", "sftp", "nfs", "git", "git+ssh", "ws", "wss", "itms-services"]);

/**
 * A URL with its query string and fragment dropped, as urlsplit/urlunsplit do
 * it: nothing is validated or normalised except the scheme's case, so an odd
 * URL in a comment comes back odd, not rejected.
 */
export function dropQuery(input: string): string {
  let url = input.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
  let scheme = "";
  const colon = url.indexOf(":");
  if (colon > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(url.slice(0, colon))) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  let netloc = "";
  if (url.startsWith("//")) {
    const end = url.slice(2).search(/[/?#]/);
    netloc = end === -1 ? url.slice(2) : url.slice(2, 2 + end);
    url = end === -1 ? "" : url.slice(2 + end);
  }
  let path = url.split("#", 1)[0]!.split("?", 1)[0]!;
  // Putting it back together, as urlunsplit does: "//" before a host, before a
  // path that itself starts "//", and before a rooted path of a web-style scheme.
  if (netloc) path = `//${netloc}${path}`;
  else if (path.startsWith("//") || (USES_NETLOC.has(scheme) && (path === "" || path.startsWith("/")))) path = `//${path}`;
  return scheme ? `${scheme}:${path}` : path;
}
