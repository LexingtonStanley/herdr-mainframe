// The headless Chrome (or Chromium, Edge, Brave) the Servers panel takes its pictures with,
// driven over the DevTools protocol, and ssh tunnels to other machines' localhost.
//
// Chrome starts the first time the panel shows, with its own profile in
// data/mainframe-web/profile, and picks its own debugging port, which it writes to
// DevToolsActivePort there. A watcher ends it when Herdr ends; the panel also ends it two
// minutes after it's hidden. Tunnels stay while Herdr runs (your browser uses them too).
import { exec, hc, appHome, window, readTextFile } from "herdr";
import { WebSocket } from "websocket";
import { Buffer } from "buffer";
import * as net from "net";
import { tunnelPort, sshDest } from "./lib.js";

export const DATA = "data/mainframe-web";
export const dataDir = () => `${appHome()}/${DATA}`;
const profile = () => `${dataDir()}/profile`;

export const sleep = (cx, ms) => new Promise((ok) => cx.timer.after(ms, () => ok()));
// A promise that gives up after `ms`.
export function within(cx, ms, promise, what = "Chrome") {
  return new Promise((ok, fail) => {
    const t = cx.timer.after(ms, () => fail(new Error(`${what} didn't answer in ${Math.round(ms / 1000)} s`)));
    promise.then((v) => { t.cancel(); ok(v); }, (e) => { t.cancel(); fail(e); });
  });
}

const BROWSERS = {
  linux: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable", "brave-browser"],
  macos: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"],
};

// Finds Herdr's own process from the shell exec starts (its parent, or further up), as $P.
// When it can't, the shell's parent: then what this starts ends with that.
const HERDR_PID = `P=$PPID
while [ "\${P:-1}" -gt 1 ]; do
  case "$(ps -o comm= -p "$P" 2>/dev/null)" in *herdr-app*|*Herdr*) break ;; esac
  P=$(ps -o ppid= -p "$P" 2>/dev/null | tr -d ' ')
done
[ "\${P:-1}" -gt 1 ] || P=$PPID
`;
// Runs "$@" in the background until it exits or Herdr ($P) does.
const WATCHED = `nohup sh -c 'P=$1; shift; "$@" >/dev/null 2>&1 & c=$!
while kill -0 "$P" 2>/dev/null && kill -0 "$c" 2>/dev/null; do sleep 5; done
kill "$c" 2>/dev/null' sh "$P" "$@" >/dev/null 2>&1 &`;

// $1 the profile folder, then the browsers to try, in order. Prints the one it started.
const LAUNCH = `D=$1; shift; B=
for b in "$@"; do
  case "$b" in /*) [ -x "$b" ] && B=$b ;; *) B=$(command -v "$b" 2>/dev/null) ;; esac
  [ -n "$B" ] && break
done
[ -n "$B" ] || { echo none; exit 0; }
${HERDR_PID}mkdir -p "$D" && rm -f "$D/DevToolsActivePort"
set -- "$B" --headless=new --remote-debugging-port=0 --user-data-dir="$D" --no-first-run --no-default-browser-check \\
  --password-store=basic --use-mock-keychain --mute-audio --disable-background-networking --disable-sync about:blank
${WATCHED}
echo "$B"`;

export class NoBrowser extends Error {}

// Chrome's browser-wide DevTools address, starting it if it isn't running. Copies of this mod
// share one launch (module state is shared by copies), and each waits for the port with its
// own timer: a copy that closes mid-start can't leave the others waiting.
let launched = null; // { at, done }: the last launch, shared for 20 s
export async function browser(cx) {
  let up = await activePort();
  if (up) return up;
  if (!launched || Date.now() - launched.at > 20000) launched = { at: Date.now(), done: launch() };
  await launched.done;
  for (let i = 0; i < 80; i++) {
    await sleep(cx, 150);
    if ((up = await activePort())) return up;
  }
  throw new Error("Chrome started but didn't open its DevTools port");
}
async function launch() {
  const platform = window()?.platform ?? "linux";
  if (platform === "windows") throw new NoBrowser("Pictures of servers need Chrome on Linux or macOS for now.");
  const r = await exec("sh", ["-c", LAUNCH, "sh", profile(), ...BROWSERS[platform]], { timeout: 15000 });
  if (r.stdout.trim() === "none") throw new NoBrowser("Pictures of servers are taken with Chrome, Chromium, Edge or Brave, and none is installed here.");
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").pop() || "Chrome didn't start");
}
// The running Chrome's address from DevToolsActivePort, if it answers.
async function activePort() {
  let text = null;
  try { text = await readTextFile(`${profile()}/DevToolsActivePort`); } catch { return null; }
  const [port, path] = String(text ?? "").split("\n");
  if (!/^\d+$/.test(port ?? "") || !path?.startsWith("/devtools/browser/")) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (!r.ok) return null;
  } catch { return null; }
  return { port: Number(port), ws: `ws://127.0.0.1:${port}${path.trim()}` };
}
// Ends this mod's Chrome, by asking it (its own DevTools port, so no other Chrome is touched).
export async function stopBrowser() {
  const up = await activePort();
  if (!up) return;
  try {
    const ws = await WebSocket.connect(up.ws);
    await ws.write(JSON.stringify({ id: 1, method: "Browser.close" }));
    await ws.close().catch(() => null);
  } catch { /* already gone */ }
}

// Where a server is loaded from here: its own address, or for another machine's localhost the
// local end of a tunnel there. `shown` turns an address on the tunnel back into the server's
// own ("localhost:5173" on lexbox, not the tunnel's port); `loaded` the other way.
export async function reach(cx, s) {
  const same = { url: s.url, shown: (u) => u, loaded: (u) => u };
  if (!s.tunnel || !s.machine) return same;
  const u = new URL(s.url);
  const remote = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  const local = await tunnel(cx, s.machine, remote);
  const theirs = u.origin, ours = `${u.protocol}//127.0.0.1:${local}`;
  // Only an address on exactly that origin changes (port 3000's, not 30001's).
  const swap = (from, to) => (href) => {
    try { const v = new URL(href); return v.origin === from ? to + v.href.slice(v.origin.length) : href; } catch { return href; }
  };
  return { url: swap(theirs, ours)(s.url), shown: swap(ours, theirs), loaded: swap(theirs, ours) };
}

// A DevTools protocol connection. Run pump(cx) in a task of its own: it reads until the socket
// closes and hands each event to the handlers in turn. A handler must not await a reply
// (send) itself, since replies are read by the same pump: start a task for that.
export class Cdp {
  static async connect(url) { return new Cdp(await WebSocket.connect(url)); }
  constructor(ws) { this.ws = ws; this.id = 0; this.waiting = new Map(); this.handlers = new Set(); this.closed = false; }
  async pump(cx) {
    try {
      for (;;) {
        const m = await this.ws.read();
        if (m === null || m === undefined) break;
        let msg;
        try { msg = JSON.parse(typeof m === "string" ? m : Buffer.from(m).toString()); } catch { continue; }
        if (msg.id !== undefined && this.waiting.has(msg.id)) {
          const w = this.waiting.get(msg.id);
          this.waiting.delete(msg.id);
          if (msg.error) w.fail(new Error(msg.error.message || "DevTools error"));
          else w.ok(msg.result ?? {});
        } else if (msg.method) {
          for (const h of [...this.handlers]) {
            try { await h(msg, cx); } catch (e) { console.warn(`mainframe-web: ${msg.method}: ${e}`); }
          }
        }
      }
    } catch { /* closed */ }
    this.closed = true;
    for (const w of this.waiting.values()) w.fail(new Error("Chrome closed the connection"));
    this.waiting.clear();
  }
  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error("Chrome closed the connection"));
    const id = ++this.id;
    const reply = new Promise((ok, fail) => this.waiting.set(id, { ok, fail }));
    this.ws.write(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }))
      .catch((e) => { const w = this.waiting.get(id); this.waiting.delete(id); w?.fail(e); });
    return reply;
  }
  // Sends without waiting for the reply.
  fire(method, params = {}, sessionId) { this.send(method, params, sessionId).catch(() => null); }
  on(handler) { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  close() { this.closed = true; this.ws.close().catch(() => null); }
}

// A page of its own in Chrome, in a window of its own: { targetId, sessionId }. (Chrome paints
// only the front tab of a window.)
export async function openTarget(cdp) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", newWindow: true });
  try {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    return { targetId, sessionId };
  } catch (e) { cdp.fire("Target.closeTarget", { targetId }); throw e; }
}

// How each connected machine is reached ({ name, target, via }), from `hc machine ls`, at most
// once a minute.
let machinesAt = 0, machineList = [];
export async function sshMachines() {
  if (Date.now() - machinesAt < 60000) return machineList;
  try {
    const r = await hc(["machine", "ls", "--json"]);
    machineList = (JSON.parse(r.stdout)?.machines ?? []).map((m) => ({ name: m.name, target: m.target, via: m.via === true }));
    machinesAt = Date.now();
  } catch { /* keep the last list */ }
  return machineList;
}
// The address a machine's ssh target really goes to (its ssh config's HostName), for a server
// there that answers other computers. Asked once a minute at most.
const hosts = new Map(); // name -> { host, at }
export async function machineHost(name) {
  const known = hosts.get(name);
  if (known && Date.now() - known.at < 60000) return known.host;
  const m = (await sshMachines()).find((x) => x.name === name);
  if (!m?.target || m.via) return name;
  const { dest, port } = sshDest(m.target);
  const r = await exec("ssh", ["-G", ...(port ? ["-p", port] : []), dest]).catch(() => null);
  const host = /^hostname (\S+)$/m.exec(r?.stdout ?? "")?.[1] || dest.replace(/^.*@/, "");
  hosts.set(name, { host, at: Date.now() });
  return host;
}

const listening = (port) => net.connect("127.0.0.1", port).then((s) => { s.close(); return true; }, () => false);

// A local port forwarded to `machine`'s localhost:`port` over ssh ($1 destination, $2 local
// port, $3 remote port, $4 ssh port or ""). "localhost" there, so a server on ::1 only works too.
const TUNNEL = `${HERDR_PID}D=$1; L=$2; R=$3; SP=$4
set -- ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30
[ -n "$SP" ] && set -- "$@" -p "$SP"
set -- "$@" -L "127.0.0.1:$L:localhost:$R" "$D"
${WATCHED}`;
// The port is the same each time (tunnelPort); when it's taken by something else (another
// tunnel, another program), the next one up.
export async function tunnel(cx, machine, port) {
  const m = (await sshMachines()).find((x) => x.name === machine);
  if (!m?.target || m.via) throw new Error(`Herdr reaches ${machine} through a command, not ssh, so its localhost can't be opened from here.`);
  const { dest, port: sshPort } = sshDest(m.target);
  // A tunnel of ours for exactly this: its ssh's command line ends with the forward and target.
  const ours = (local) => exec("pgrep", ["-f", "--", `-L 127\\.0\\.0\\.1:${local}:localhost:${port} ${dest.replace(/[^A-Za-z0-9@_-]/g, "\\$&")}$`])
    .then((r) => r.code === 0, () => false);
  const first = tunnelPort(machine, port);
  for (let i = 0; i < 16; i++) {
    const local = 41000 + ((first - 41000 + i) % 4000);
    if (await ours(local)) {
      for (let j = 0; j < 40 && !(await listening(local)); j++) await sleep(cx, 250);
      return local;
    }
    if (await listening(local)) continue; // someone else's
    await exec("sh", ["-c", TUNNEL, "sh", dest, String(local), String(port), sshPort], { timeout: 10000 });
    for (let j = 0; j < 40; j++) {
      if (await listening(local)) return local;
      await sleep(cx, 250);
    }
    throw new Error(`Couldn't open an ssh tunnel to ${machine}.`);
  }
  throw new Error(`No free port here for a tunnel to ${machine}.`);
}
