// The Servers panel: every dev server serving pages right now, on this computer and on each
// connected one, as a card with a picture of its page; and the ones you've pinned, kept even
// while they're down. A card opens its server in your browser (another machine's localhost
// through an ssh tunnel to it). Pinned servers are shared("mainframe.servers").
import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { theme, shared, setShared, spaces, layout, window, machines, exec, appHome, readTextFile, checking } from "herdr";
import { Buffer } from "buffer";
import * as fs from "fs/promises";
import { browser, stopBrowser, Cdp, openTarget, reach, machineHost, sleep, within, DATA, dataDir } from "./chrome.js";
import { serverList, normalizeUrl, shortUrl, newId, parseListeners, answersOthers, spaceFor, listenerName, foundId, pinnedFor, thumbName } from "./lib.js";

export const MOD = "mainframe-web", SERVERS = "mainframe.servers";
// How often it looks for running servers, retakes a picture, and how long Chrome stays once
// the panel is hidden. Pictures older than a week are deleted.
const SCAN_MS = 15000, PICTURE_MS = 300000, IDLE_MS = 120000, KEEP_MS = 7 * 86400000;
const text = (value, color, size = 12) => div().min_w(0).text_size(size).text_color(color).child(value);

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export class Panel {
  init(_p, cx) {
    this.size = null;
    this.pictures = new Map(); // card id -> { path, taken, fresh, ok, why, title }
    this.found = new Map(); // machine (null: this computer) -> { list: [server + { l }], at }
    this.scanning = false; this.scannedAt = 0; this.capturing = null; this.opening = null;
    this.cdp = null; this.shownAt = 0; this.problem = null;
    this.input = InputState.new({ placeholder: "Pin a port or address: 3000, localhost:5173/app" });
    this.input.on("submit", (_e, cx) => this.addTyped(cx));
    if (checking()) return;
    // Left by the earlier version, which showed servers in tabs of their own.
    for (const key of ["mainframe.web.panes", "mainframe.web.focus"]) if (shared(key) != null) setShared(key, null);
    cx.spawn(async (cx) => {
      this.detect = await readTextFile(`${appHome()}/mods/${MOD}/detect.sh`).catch(() => null);
      await this.loadPictures();
      cx.notify();
    });
    cx.timer.every(1000, (cx) => this.tick(cx));
  }

  servers() { return serverList(shared(SERVERS)); }
  save(list) { setShared(SERVERS, list.map(({ id, name, named, url, machine, tunnel }) => ({ id, name, named, url, machine, tunnel }))); }

  // Running servers, by computer (this one first), without the pinned ones.
  running() {
    const pinned = this.servers();
    return [null, ...[...this.found.keys()].filter(Boolean).sort()].map((machine) => ({
      machine,
      list: (this.found.get(machine)?.list ?? []).filter((s) => !pinnedFor(pinned, machine, s.l.port)),
    }));
  }
  // Every card, in the order their pictures are taken.
  cards() { return [...this.servers(), ...this.running().flatMap((g) => g.list)]; }

  // The pictures already taken (data/mainframe-web/thumbs/<id>-<ms>.jpg): the newest of each.
  async loadPictures() {
    const dir = `${dataDir()}/thumbs`;
    await fs.mkdir(dir, { recursive: true }).catch(() => null);
    for (const name of await fs.readdir(dir).catch(() => [])) {
      const t = thumbName(name), old = t && this.pictures.get(t.id);
      if (!t || Date.now() - t.at > KEEP_MS || (old && old.taken >= t.at)) { fs.unlink(`${dir}/${name}`).catch(() => null); continue; }
      if (old) fs.unlink(`${appHome()}/${old.path}`).catch(() => null);
      this.pictures.set(t.id, { path: `${DATA}/thumbs/${name}`, taken: t.at, fresh: Date.now() - t.at < PICTURE_MS, ok: true });
    }
  }

  // Whether the panel shows (Chrome is only wanted then).
  shown() {
    if (window()?.visible === false) return false;
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body"), deck = find(root, "deck");
    return Boolean(panel && !panel.hidden && body?.active === "servers" && (!deck?.active || deck.active === "desktop"));
  }

  tick(cx) {
    if (!this.shown()) {
      if (this.shownAt && Date.now() - this.shownAt > IDLE_MS) {
        this.shownAt = 0;
        this.cdp?.close(); this.cdp = null;
        stopBrowser();
      }
      return;
    }
    this.shownAt = Date.now();
    if (!this.scanning && Date.now() - this.scannedAt > SCAN_MS) cx.spawn((cx) => this.scan(cx));
    if (!this.capturing) {
      const stale = this.cards().find((s) => { const p = this.pictures.get(s.id); return !p?.fresh || Date.now() - p.taken > PICTURE_MS; });
      if (stale) {
        this.capturing = stale.id;
        cx.spawn(async (cx) => { try { await this.picture(cx, stale); } finally { this.capturing = null; cx.notify(); } });
      }
    }
  }

  // What's serving pages on this computer and on each connected one (detect.sh there).
  async scan(cx) {
    if (!this.detect) return;
    this.scanning = true; cx.notify();
    const names = [null, ...machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name)];
    await Promise.all(names.map(async (name) => {
      try {
        const r = await exec("sh", ["-c", this.detect], name ? { on: name, timeout: 10000 } : { timeout: 10000 });
        const list = [];
        for (const l of parseListeners(r.stdout)) list.push({ ...(await this.endpoint(name, l)), id: foundId(name, l.port), named: false, l });
        this.found.set(name, { list, at: Date.now() });
      } catch { this.found.delete(name); } // not reachable, or no sh there (Windows)
    }));
    for (const key of [...this.found.keys()]) if (!names.includes(key)) this.found.delete(key);
    this.scanning = false; this.scannedAt = Date.now();
    cx.notify();
  }

  // Where a running server is reached from here: this computer's by localhost; another
  // machine's by its address when it answers other computers, else through an ssh tunnel to
  // its localhost.
  async endpoint(machine, l) {
    const name = listenerName(l);
    if (!machine) return { name, url: `http://localhost:${l.port}/`, machine: null, tunnel: false };
    if (answersOthers(l.addr)) return { name, url: `http://${await machineHost(machine)}:${l.port}/`, machine, tunnel: false };
    return { name, url: `http://localhost:${l.port}/`, machine, tunnel: true };
  }

  // Our connection to Chrome.
  async connection(cx) {
    if (this.cdp && !this.cdp.closed) return this.cdp;
    const b = await within(cx, 20000, browser(cx));
    const cdp = await within(cx, 8000, Cdp.connect(b.ws));
    cx.spawn(async (cx) => { await cdp.pump(cx); if (this.cdp === cdp) this.cdp = null; });
    this.cdp = cdp;
    return cdp;
  }

  // A picture of a server's page (1280 × 800, kept at 480 × 300), and whether it answers. A
  // pinned server named after its address takes its page's title.
  async picture(cx, s) {
    const old = this.pictures.get(s.id), keep = old ?? { path: null, taken: 0 };
    let cdp, target = null;
    try {
      cdp = await this.connection(cx);
      target = await within(cx, 8000, openTarget(cdp));
      const sid = target.sessionId;
      await cdp.send("Page.enable", {}, sid);
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sid);
      const { url } = await reach(cx, s);
      let off = null;
      const loaded = within(cx, 8000, new Promise((ok) => { off = cdp.on((m) => { if (m.sessionId === sid && m.method === "Page.loadEventFired") ok(); }); }), "The page").catch(() => null);
      const r = await within(cx, 15000, cdp.send("Page.navigate", { url }, sid), "The page");
      if (r.errorText) {
        off?.();
        this.pictures.set(s.id, { ...keep, ok: false, why: r.errorText, fresh: true, taken: Date.now() });
        return;
      }
      await loaded; off?.();
      await sleep(cx, 900); // the page's own scripts draw after load
      const shot = await within(cx, 10000, cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 72, clip: { x: 0, y: 0, width: 1280, height: 800, scale: 0.375 } }, sid));
      const at = Date.now(), path = `${DATA}/thumbs/${s.id}-${at}.jpg`;
      await fs.mkdir(`${dataDir()}/thumbs`, { recursive: true });
      await fs.writeFile(`${appHome()}/${path}`, Buffer.from(shot.data, "base64"));
      if (old?.path) fs.unlink(`${appHome()}/${old.path}`).catch(() => null);
      const info = await cdp.send("Target.getTargetInfo", { targetId: target.targetId }).catch(() => null);
      const title = String(info?.targetInfo?.title ?? "").trim().slice(0, 80);
      const real = title && !/^(localhost|127\.|\[)/.test(title) ? title : null;
      this.pictures.set(s.id, { path, ok: true, fresh: true, taken: at, title: real });
      if (real && !s.named) {
        const list = this.servers(), mine = list.find((x) => x.id === s.id);
        if (mine && mine.name !== real) { mine.name = real; this.save(list); }
      }
      this.problem = null;
    } catch (e) {
      const why = String(e?.message ?? e), chrome = /Chrome|Edge|Brave|browser|connection/i.test(why);
      // Chrome itself failing: try again in ten seconds rather than five minutes.
      this.pictures.set(s.id, { ...keep, ok: keep.ok ?? false, fresh: true, why, taken: chrome ? Date.now() - PICTURE_MS + 10000 : Date.now() });
      if (chrome) this.problem = why;
    } finally {
      if (target && cdp && !cdp.closed) cdp.fire("Target.closeTarget", { targetId: target.targetId });
    }
  }

  // Opens a server in the system's browser: another machine's localhost by the tunnel's end
  // here (which stays while Herdr runs).
  async open(cx, s) {
    this.opening = s.id; cx.notify();
    try { cx.open_url((await reach(cx, s)).url); this.problem = null; } catch (e) { this.problem = String(e?.message ?? e); }
    this.opening = null; cx.notify();
  }

  add(server, cx) {
    const list = this.servers();
    const same = list.find((x) => x.url === server.url && x.machine === (server.machine ?? null));
    if (same) return same;
    const s = { id: newId(new Set(list.map((x) => x.id))), named: false, tunnel: false, ...server, machine: server.machine ?? null };
    this.save([...list, s]);
    cx.notify();
    return s;
  }
  addTyped(cx) {
    const url = normalizeUrl(this.input.value());
    if (!url) { this.problem = "Type a port (3000) or an address (localhost:5173, http://…)."; cx.notify(); return; }
    this.problem = null;
    this.add({ name: shortUrl(url), url }, cx);
    this.input.set_value("");
  }
  // Pins a running server, with the picture it already has.
  pin(s, cx) {
    const { l, id: _id, ...server } = s;
    const pinned = this.add({ ...server, name: l.title || this.pictures.get(s.id)?.title || s.name }, cx);
    const pic = this.pictures.get(s.id);
    if (pic && !this.pictures.has(pinned.id)) { this.pictures.set(pinned.id, { ...pic, fresh: false }); this.pictures.delete(s.id); }
  }
  remove(s, cx) {
    this.save(this.servers().filter((x) => x.id !== s.id));
    const pic = this.pictures.get(s.id);
    if (pic?.path) fs.unlink(`${appHome()}/${pic.path}`).catch(() => null);
    this.pictures.delete(s.id);
    cx.notify();
  }

  card(s, w, t, pinned) {
    const pic = this.pictures.get(s.id);
    // A running one answered just now; a pinned one as its last picture found it.
    const answering = pinned ? (pic?.fresh ? pic.ok : null) : true;
    const h = Math.round(w * 10 / 16);
    const name = pinned ? s.name : s.l.title || pic?.title || s.name;
    let sub;
    if (this.opening === s.id) sub = s.tunnel ? `Opening through ${s.machine}…` : "Opening…";
    else if (pinned) sub = [s.machine, shortUrl(s.url)].filter(Boolean).join("  ");
    else {
      const space = spaceFor(s.l.folder, s.machine, spaces());
      sub = [`:${s.l.port}`, space ? space.name : s.l.folder ? s.l.folder.replace(/\/+$/, "").split("/").pop() : s.l.program].filter(Boolean).join("  ");
    }
    const preview = div().id(`pic-${s.id}`).w(w).h(h).flex_none().overflow_hidden().bg(t.background).border_b(1).border_color(t.border);
    if (pic?.path) preview.child(image(pic.path).w(w).h(h).when(answering === false, (el) => el.opacity(0.35)));
    else preview.child(v_flex().size_full().items_center().justify_center().gap(6).text_color(t.dim)
      .child(svg(`mods/${MOD}/globe.svg`).size(20))
      .child(text(answering === false ? "Not answering" : this.capturing === s.id ? "Taking a picture…" : "No picture yet", t.dim, 11)));
    const tool = pinned
      ? ["unpin", "mods/pane/close.svg", "Unpin", (cx) => this.remove(s, cx)]
      : ["pin", `mods/${MOD}/pin.svg`, "Pin: keep this card, even while it's down", (cx) => this.pin(s, cx)];
    const dot = div().size(7).flex_none().rounded(4).bg(answering === null ? t.dim : answering ? (t.ansi2 || t.accent) : (t.ansi1 || t.blocked));
    const tip = answering === false && pic?.why ? `${name}: not answering (${pic.why.replace(/^net::/, "")}). Click to try it in your browser.` : `Open ${name} in your browser`;
    return v_flex().id(`card-${s.id}`).w(w).flex_none().rounded(8).overflow_hidden().border(1).border_color(t.border).bg(t.surface)
      .cursor_pointer().hover((st) => st.border_color(t.accent)).on_click((_e, cx) => cx.spawn((cx) => this.open(cx, s))).tooltip(tip)
      .child(preview)
      .child(v_flex().pl(8).pr(4).pt(5).pb(6).gap(2)
        .child(h_flex().gap(6).items_center()
          .child(dot).child(text(name, t.foreground, 12.5).font_semibold().flex_1().truncate())
          .child(div().id(`${tool[0]}-${s.id}`).size(20).flex_none().flex().items_center().justify_center().rounded(5)
            .text_color(t.muted).cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); tool[3](cx); })
            .child(svg(tool[1]).size(12)).tooltip(tool[2])))
        .child(text(sub, t.muted, 11).pl(13).truncate()));
  }

  grid(cards, w, t, pinned) {
    const grid = h_flex().flex_wrap().gap(8);
    for (const s of cards) grid.child(this.card(s, w, t, pinned));
    return grid;
  }

  render() {
    const t = theme(), pinned = this.servers(), groups = this.running();
    const width = this.size?.width ?? 368, inner = width - 20;
    const cols = inner >= 330 ? 2 : 1, w = Math.floor((inner - (cols - 1) * 8) / cols);
    const heading = (value) => text(value, t.foreground, 12.5).font_semibold().px(2);
    const header = h_flex().h(38).flex_none().px(10).gap(6).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .child(text("Servers", t.foreground, 14).font_bold().flex_1())
      .child(div().id("servers-scan").flex_none().px(8).py(3).rounded(4).cursor_pointer().bg(t.surface).text_color(t.foreground).text_size(11)
        .hover((st) => st.bg(t.hover)).on_click((_e, cx) => { this.scannedAt = 0; for (const p of this.pictures.values()) p.fresh = false; cx.notify(); })
        .child(this.scanning ? "Looking…" : "Refresh").tooltip("Look for running servers again and retake the pictures"));
    const add = h_flex().gap(6).items_center()
      .child(div().flex_1().min_w(0).child(Input.new(this.input).h(28).px(8).rounded(6).text_size(12).bg(t.background).text_color(t.foreground).border(1).border_color(t.border)))
      .child(h_flex().id("servers-add").h(28).px(10).flex_none().items_center().rounded(6).cursor_pointer().bg(t.raised).border(1).border_color(t.border)
        .text_size(12).text_color(t.foreground).hover((st) => st.bg(t.hover)).on_click((_e, cx) => this.addTyped(cx)).child("Pin"));
    const body = v_flex().id("servers-body").flex_1().min_h(0).p(10).gap(10).overflow_y_scrollbar().child(add);
    if (this.problem) body.child(text(this.problem, t.ansi1 || t.blocked, 11.5));
    if (pinned.length) body.child(v_flex().gap(6).child(heading("Pinned")).child(this.grid(pinned, w, t, true)));

    const now = v_flex().gap(6).child(heading("Running now"));
    let any = false;
    for (const { machine, list } of groups) {
      if (!list.length) continue;
      any = true;
      now.child(text(machine ?? "This computer", t.muted, 11).px(2).pt(2));
      now.child(this.grid(list, w, t, false));
    }
    if (!any) {
      const where = ["this computer", ...[...this.found.keys()].filter(Boolean)].join(", ");
      now.child(text(this.scannedAt ? `Nothing${pinned.length ? " else" : ""} on ${where} is serving a page right now.` : "Looking…", t.muted, 11.5).px(2));
    }
    body.child(now.when(pinned.length > 0, (el) => el.pt(8).border_t(1).border_color(t.border)));
    return v_flex().id("root").size_full().min_w(0).bg(t.canvas)
      .on_size_change((size, cx) => { this.size = size; cx.notify(); })
      .child(header).child(body);
  }

  async close() { this.cdp?.close(); }
}
