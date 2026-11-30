// What the Servers panel works out without Herdr or Chrome: addresses, the pinned list, what a
// computer is listening on, and the cards' ids. `bun test` runs lib.test.js.

// An address as someone types it, made whole: "3000" and ":3000" are this computer's port,
// "localhost:5173/app" gets http://. Null for anything that isn't an http(s) address with a host.
export function normalizeUrl(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  if (/^\d{2,5}$/.test(s)) s = `localhost:${s}`;
  else if (/^:\d{2,5}(\/|$)/.test(s)) s = `localhost${s}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  let u;
  try { u = new URL(s); } catch { return null; }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
  return u.href;
}

// "localhost:3000", or "localhost:3000/app?x=1": an address without its scheme or a bare "/".
export function shortUrl(href) {
  try {
    const u = new URL(href);
    return `${u.host}${u.pathname === "/" ? "" : u.pathname}${u.search}`;
  } catch { return String(href ?? ""); }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);
export const isLoopback = (host) => LOOPBACK.has(String(host).toLowerCase()) || /^127\./.test(host);

// The pinned servers as kept in shared("mainframe.servers"), checked: { id, name, named, url,
// machine, tunnel }. `url` is the address on its own machine; `tunnel` (another machine's
// localhost) means it's reached through ssh. Anything malformed or repeated is dropped.
export function serverList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set(), out = [];
  for (const s of value) {
    if (!s || typeof s.id !== "string" || seen.has(s.id)) continue;
    const url = normalizeUrl(s.url);
    if (!url) continue;
    seen.add(s.id);
    const machine = typeof s.machine === "string" && s.machine ? s.machine : null;
    const name = typeof s.name === "string" && s.name.trim() ? s.name.trim().slice(0, 80) : shortUrl(url);
    out.push({ id: s.id, name, named: s.named === true, url, machine, tunnel: Boolean(machine) && s.tunnel === true });
  }
  return out;
}

// A new server's id: short, and not one already taken.
export function newId(taken, random = Math.random) {
  for (;;) {
    const id = `s${Math.floor(random() * 36 ** 6).toString(36).padStart(6, "0")}`;
    if (!taken.has(id)) return id;
  }
}

// detect.sh's lines (port, address, pid, program, folder, page title; tab-separated) as
// { port, addr, pid, program, folder, title }, one per port, lowest port first.
export function parseListeners(text) {
  const out = [], seen = new Set();
  for (const line of String(text ?? "").split("\n")) {
    const [port, addr = "", pid = "", program = "", folder = "", title = ""] = line.split("\t");
    const p = Number(port);
    if (!/^\d+$/.test(port ?? "") || p < 1 || p > 65535 || seen.has(p)) continue;
    seen.add(p);
    // ss cuts names at 15 characters: "next-server (v1" is next-server.
    out.push({ port: p, addr, pid: Number(pid) || null, program: program.replace(/\s*\([^)]*$/, ""), folder, title: entities(title).replace(/\s+/g, " ").trim().slice(0, 80) });
  }
  return out.sort((a, b) => a.port - b.port);
}

// A page title's character references, as text.
const NAMED = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", middot: "·", mdash: "—", ndash: "–" };
export function entities(s) {
  return String(s ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

// Whether a listener on that address answers other computers too (else, from here, it takes
// a tunnel to its machine's localhost).
export function answersOthers(addr) {
  const a = String(addr ?? "").replace(/%.*$/, "").replace(/^\[|\]$/g, "");
  if (a === "*" || a === "0.0.0.0" || a === "::") return true;
  return a !== "" && !isLoopback(a);
}

const HOME = /^(\/(home|Users)\/[^/]+|\/root|~)$/;
// The space a folder belongs to on that machine: the one whose folder holds it most closely.
export function spaceFor(folder, machine, spaces) {
  if (!folder) return null;
  let best = null;
  for (const s of spaces ?? []) {
    if ((s.machine ?? null) !== (machine ?? null) || !s.folder) continue;
    const root = s.folder.replace(/\/+$/, "");
    if (!root || HOME.test(root)) continue; // a space at home holds everything: no help
    if ((folder === root || folder.startsWith(`${root}/`)) && (!best || root.length > best.folder.replace(/\/+$/, "").length)) best = s;
  }
  return best;
}

// A listener's name before its page has said: its page title, else its program and folder.
export function listenerName(l) {
  if (l.title) return l.title;
  const folder = l.folder ? l.folder.replace(/\/+$/, "").split("/").pop() : "";
  return [l.program, folder].filter(Boolean).join(" in ") || `Port ${l.port}`;
}

// The local port a tunnel to `machine`'s `port` uses: the same one each time, out of the way.
export function tunnelPort(machine, port) {
  let h = 2166136261;
  for (const c of `${machine}:${port}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return 41000 + (h % 4000);
}

// An ssh destination as hc keeps it ("user@host", "alias", "user@host:2222"): the host part
// and the port, if one is given.
export function sshDest(target) {
  const m = /^([^\s:]+):(\d{1,5})$/.exec(String(target ?? ""));
  return m ? { dest: m[1], port: m[2] } : { dest: String(target ?? ""), port: "" };
}

// A running server's card id (its picture is kept by it): "f-local-3000", "f-m-lexbox-5173".
export function foundId(machine, port) {
  const m = machine ? `m-${String(machine).toLowerCase().replace(/[^a-z0-9]+/g, "-")}` : "local";
  return `f-${m}-${port}`;
}

// The pinned server that is this running one (same machine and port), if one is.
export function pinnedFor(pinned, machine, port) {
  return (pinned ?? []).find((s) => {
    if ((s.machine ?? null) !== (machine ?? null)) return false;
    let u;
    try { u = new URL(s.url); } catch { return false; }
    if ((u.port || (u.protocol === "https:" ? "443" : "80")) !== String(port)) return false;
    return Boolean(machine) || isLoopback(u.hostname);
  }) ?? null;
}

// A picture's file name, "<id>-<ms>.jpg", as { id, at }; null for anything else.
export function thumbName(name) {
  const m = /^([a-z0-9][a-z0-9-]*)-(\d{12,})\.jpg$/.exec(String(name ?? ""));
  return m ? { id: m[1], at: Number(m[2]) } : null;
}
