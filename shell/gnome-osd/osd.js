import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Pango from "gi://Pango";
import Soup from "gi://Soup?version=3.0";
import St from "gi://St";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

/**
 * Hot-reloadable OpenScribe GNOME Wayland OSD controller.
 * Fixed-width, click-through, non-focus-stealing bottom-center pill.
 * Status is indicated purely by color (2px pill border + 16px symbolic mic icon, no status text):
 *   - Red    : Push-to-Talk recording
 *   - Blue   : Hands-Free listening
 *   - Purple : Transcribing / flushing
 * Live interim text uses Pango START ellipsization to keep the latest visible text.
 */
export class OsdController {
  enable() {
    this._soup = new Soup.Session();
    this._ws = null;
    this._retryId = 0;

    this._pill = new St.BoxLayout({
      style_class: "openscribe-osd-pill ptt",
      vertical: false,
      reactive: false,
      can_focus: false,
      visible: false,
      x_align: Clutter.ActorAlign.FILL,
      y_align: Clutter.ActorAlign.CENTER,
    });

    this._icon = new St.Icon({
      icon_name: "audio-input-microphone-symbolic",
      icon_size: 16,
      style_class: "openscribe-osd-icon",
      y_align: Clutter.ActorAlign.CENTER,
    });

    this._interimLabel = new St.Label({
      style_class: "openscribe-osd-text",
      text: "",
      x_expand: true,
      x_align: Clutter.ActorAlign.START,
      y_align: Clutter.ActorAlign.CENTER,
    });
    this._interimLabel.clutter_text.single_line_mode = true;
    this._interimLabel.clutter_text.ellipsize = Pango.EllipsizeMode.START;

    this._pill.add_child(this._icon);
    this._pill.add_child(this._interimLabel);
    Main.uiGroup.add_child(this._pill);

    this._connect();
  }

  disable() {
    if (this._retryId) {
      GLib.source_remove(this._retryId);
      this._retryId = 0;
    }
    if (this._ws) {
      try {
        this._ws.close(Soup.WebsocketCloseCode.NORMAL, null);
      } catch {}
      this._ws = null;
    }
    this._soup?.abort();
    this._soup = null;
    this._pill?.destroy();
    this._pill = null;
  }

  _scheduleRetry() {
    if (this._retryId) return;
    this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
      this._retryId = 0;
      this._connect();
      return GLib.SOURCE_REMOVE;
    });
  }

  _connect() {
    const rtPath = GLib.build_filenamev([GLib.get_user_runtime_dir(), "openscribe.runtime.json"]);
    try {
      const [ok, bytes] = GLib.file_get_contents(rtPath);
      if (!ok) {
        this._scheduleRetry();
        return;
      }
      const rt = JSON.parse(new TextDecoder().decode(bytes));
      const wsUrl = `ws://127.0.0.1:${rt.port}/ws?token=${encodeURIComponent(rt.token)}`;
      const msg = Soup.Message.new("GET", wsUrl);

      this._soup.websocket_connect_async(msg, null, [], GLib.PRIORITY_DEFAULT, null, (sess, res) => {
        try {
          this._ws = sess.websocket_connect_finish(res);
          this._ws.connect("message", (_ws, _type, payload) => {
            try {
              const evt = JSON.parse(new TextDecoder().decode(payload.get_data()));
              if (evt.type === "state") this._updateHud(evt.data);
            } catch {}
          });
          this._ws.connect("closed", () => {
            this._ws = null;
            this._hideHud();
            this._scheduleRetry();
          });
        } catch {
          this._ws = null;
          this._scheduleRetry();
        }
      });
    } catch {
      this._scheduleRetry();
    }
  }

  _updateHud(snap) {
    const active =
      snap.state === "ptt_recording" ||
      snap.state === "double_tap_wait" ||
      snap.state === "handsfree_recording" ||
      snap.state === "committing";

    if (!active) {
      this._hideHud();
      return;
    }

    let modeClass = "ptt";
    if (snap.state === "committing") modeClass = "committing";
    else if (snap.state === "handsfree_recording" || snap.mode === "handsfree") modeClass = "handsfree";

    this._pill.style_class = `openscribe-osd-pill ${modeClass}`;
    this._interimLabel.text = (snap.interimText || "").trim();

    const monitor = Main.layoutManager.currentMonitor;
    this._pill.visible = true;
    const [, natWidth] = this._pill.get_preferred_width(-1);
    const [, natHeight] = this._pill.get_preferred_height(-1);
    const x = Math.round(monitor.x + (monitor.width - natWidth) / 2);
    const y = Math.round(monitor.y + monitor.height - natHeight - 72);
    this._pill.set_position(x, y);
  }

  _hideHud() {
    if (this._pill) this._pill.visible = false;
  }
}
