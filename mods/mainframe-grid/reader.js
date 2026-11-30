import { div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { exec, shared } from "herdr";

// Read just the tail on the owning machine. Partial JSONL records can wait until the next read.
function messages(text) {
  const out = [];
  for (const line of text.split("\n")) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const m = e?.type === "response_item" ? e.payload : e?.message;
    if (!m) continue;
    if (m.type === "function_call") out.push(["TOOL", m.name]);
    if (m.role !== "user" && m.role !== "assistant") continue;
    const parts = Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }];
    for (const p of parts) {
      if (p?.type === "tool_use") out.push(["TOOL", p.name]);
      else if (typeof p?.text === "string" && ["text", "input_text", "output_text"].includes(p.type))
        out.push([m.role.toUpperCase(), p.text.slice(0, 2000)]);
    }
  }
  return out.slice(-30).reverse();
}

// The file's identity, size and time ("=<that>" when it's what the caller had, $2), else
// "+<that>" and its last 128 KiB: an unchanged transcript costs a stat, not its tail.
const TAIL = `sig=$(stat -L -c '%i %s %Y' "$1" 2>/dev/null || stat -L -f '%i %z %m' "$1" 2>/dev/null) || exit 3
[ -n "$sig" ] || exit 3
if [ "$sig" = "$2" ]; then echo "=$sig"; exit 0; fi
echo "+$sig"; tail -c 131072 "$1"`;

export class Reader {
  refresh(view, cx) {
    if (!view || this.busy) return;
    const latest = (shared("mainframe.info") ?? {})[view.owner]?.inner?.find(x => x.id === view.id);
    const file = latest?.file || view.file;
    if (!file) return;
    // Another sub-agent, or the same one's file moved: read it whole again.
    const same = this.key === view.key && this.file === file;
    this.busy = true;
    cx.spawn(async cx => {
      let changed = true;
      try {
        const r = await exec("sh", ["-c", TAIL, "sh", file, same ? this.sig ?? "" : ""], { on: view.on, timeout: 6000 });
        const nl = r.stdout.indexOf("\n"), head = nl < 0 ? r.stdout : r.stdout.slice(0, nl);
        if (r.code === 0 && head.startsWith("=")) changed = false;
        else if (r.code !== 0 && this.sig === null && this.key === view.key && this.note === "Transcript unavailable on the parent’s computer.") changed = false; // still unreadable
        else {
          this.sig = r.code === 0 ? head.slice(1) : null;
          this.rows = r.code === 0 ? messages(nl < 0 ? "" : r.stdout.slice(nl + 1)) : [];
          this.note = r.code === 0 ? "Waiting for readable transcript entries…" : "Transcript unavailable on the parent’s computer.";
        }
      } catch {
        if (this.sig === null && this.key === view.key && this.note === "Could not reach the parent’s computer.") changed = false;
        this.rows = []; this.sig = null; this.note = "Could not reach the parent’s computer.";
      } finally {
        this.key = view.key; this.file = file; this.busy = false;
        if (changed) cx.notify();
      }
    });
  }
  render(view, t) {
    if (!view) return div();
    const rows = this.key === view.key ? this.rows ?? [] : [];
    return v_flex().id(`reader-${view.key}`).size_full().min_h(0).p(16).gap(10).overflow_y_scrollbar().bg(t.background)
      .child(div().text_size(11).font_bold().text_color(t.accent).child("SUB-AGENT   /   TASK"))
      .child(div().text_size(16).font_bold().text_color(t.foreground).child(view.title))
      .child(div().text_size(12).text_color(t.muted).child([view.detail, `Parent: ${view.parentName || view.owner}`].filter(Boolean).join("   ·   ")))
      .child(div().text_size(11).font_bold().text_color(t.accent).child("RECENT TRANSCRIPT   /   NEWEST FIRST"))
      .when(!rows.length, el => el.child(div().text_size(12).text_color(t.muted).child(this.key === view.key ? this.note : view.file ? "Reading…" : "No transcript path has been reported.")))
      .children(rows.map(([role, text]) => v_flex().flex_none().gap(3).p(9).rounded(6).bg(t.surface)
        .child(div().text_size(10).text_color(t.dim).child(role))
        .child(div().text_size(12).text_color(t.foreground).child(text))));
  }
}
