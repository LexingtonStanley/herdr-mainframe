// Dev servers in Herdr: the Servers panel ({ view: "panel" }, panel.js). A tab left by the
// earlier version, which showed a server in a tab of its own, says where servers open now.
// See RECIPE.md, "Servers".
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { props, theme } from "herdr";
import { Panel } from "./panel.js";

class Moved {
  init() {}
  render() {
    const t = theme();
    return v_flex().id("root").size_full().items_center().justify_center().gap(8).p(24).bg(t.background)
      .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Servers open in your browser now"))
      .child(div().max_w(420).text_size(12.5).text_color(t.muted).text_center()
        .child("Close this tab, and click the server's card in the Servers panel (Ctrl+Shift+S)."));
  }
}

export default class Web extends View {
  init(p, cx) {
    const given = p ?? props() ?? {};
    this.impl = given.view === "panel" ? new Panel() : new Moved();
    this.impl.init(given, cx);
  }
  render(cx) { return this.impl.render(cx); }
  async close(cx) { await this.impl.close?.(cx); }
}
