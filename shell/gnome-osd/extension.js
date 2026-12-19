import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";

/**
 * Permanent thin hot-reload loader for OpenScribe Floating OSD.
 * Dynamically imports `./osd.js?v=<timestamp>` on every enable() so disabling and
 * re-enabling the extension reloads BOTH osd.js and stylesheet.css in <100 ms
 * without ever needing another GNOME Wayland relogin.
 */
export default class OpenScribeOsdExtension extends Extension {
  enable() {
    this._gen = (this._gen ?? 0) + 1;
    const gen = this._gen;
    this._controller = null;

    void import(`./osd.js?v=${Date.now()}`)
      .then(({ OsdController }) => {
        if (this._gen !== gen) return;
        this._controller = new OsdController();
        this._controller.enable();
      })
      .catch((err) => logError(err, "OpenScribe OSD load failed"));
  }

  disable() {
    this._gen = (this._gen ?? 0) + 1;
    this._controller?.disable();
    this._controller = null;
  }
}
