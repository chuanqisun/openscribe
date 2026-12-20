#!/usr/bin/env gjs -m
/**
 * OpenScribe single-instance, on-demand WebKitGTK mini-window launcher.
 * Probes WebKit 6.0 (GTK4 + Libadwaita) BEFORE importing Gtk so there is never
 * a GTK 4.0 vs GTK 3.0 GI collision, falling back cleanly to WebKit2 4.1 (GTK3).
 */
import System from "system";

if (!ARGV[0]) {
  printerr("Usage: gjs -m shell/webview.gjs <http://127.0.0.1:port/?token=...>");
  System.exit(1);
}

const APP_ID = "dev.openscribe.MiniUI";

let WebKit6 = null;
try {
  WebKit6 = (await import("gi://WebKit?version=6.0")).default;
} catch {}

const { default: Gio } = await import("gi://Gio");
const { default: GLib } = await import("gi://GLib");

// GTK 3 on Wayland sets xdg_toplevel.app_id from GLib prgname ("gjs" by default)
// instead of Gtk.Application's application_id, preventing GNOME/Wayland docks from
// matching StartupWMClass=dev.openscribe.MiniUI in openscribe.desktop.
GLib.set_prgname(APP_ID);
GLib.set_application_name("OpenScribe");

function attachExternalLinkHandler(webview, WK) {
  webview.connect("decide-policy", (_view, decision, type) => {
    if (
      type !== WK.PolicyDecisionType.NAVIGATION_ACTION &&
      type !== WK.PolicyDecisionType.NEW_WINDOW_ACTION
    ) {
      return false;
    }
    const uri = decision.get_navigation_action?.()?.get_request?.()?.get_uri?.() ?? "";
    if (/^https?:\/\//i.test(uri) && !uri.startsWith("http://127.0.0.1:")) {
      decision.ignore();
      try {
        Gio.AppInfo.launch_default_for_uri(uri, null);
      } catch {}
      return true;
    }
    return false;
  });
}

let app;
let createWindow;

if (WebKit6) {
  await import("gi://Gtk?version=4.0");
  const { default: Adw } = await import("gi://Adw?version=1");
  app = new Adw.Application({
    application_id: APP_ID,
    flags: Gio.ApplicationFlags.HANDLES_COMMAND_LINE,
  });
  createWindow = (onClosed) => {
    Adw.StyleManager.get_default().set_color_scheme(Adw.ColorScheme.PREFER_DARK);
    const win = new Adw.ApplicationWindow({
      application: app,
      title: "OpenScribe",
      icon_name: "openscribe",
      default_width: 390,
      default_height: 540,
    });
    const toolbar = new Adw.ToolbarView();
    toolbar.add_top_bar(new Adw.HeaderBar());
    const webview = new WebKit6.WebView();
    webview.vexpand = true;
    webview.hexpand = true;
    webview.get_settings().enable_developer_extras = true;
    attachExternalLinkHandler(webview, WebKit6);
    toolbar.set_content(webview);
    win.set_content(toolbar);
    win.connect("close-request", () => {
      onClosed();
      return false;
    });
    return { win, webview };
  };
} else {
  const { default: Gtk } = await import("gi://Gtk?version=3.0");
  const { default: WebKit2 } = await import("gi://WebKit2?version=4.1");
  app = new Gtk.Application({
    application_id: APP_ID,
    flags: Gio.ApplicationFlags.HANDLES_COMMAND_LINE,
  });
  createWindow = (onClosed) => {
    const settings = Gtk.Settings.get_default();
    if (settings) settings.gtk_application_prefer_dark_theme = true;
    const win = new Gtk.ApplicationWindow({
      application: app,
      title: "OpenScribe",
      icon_name: "openscribe",
      default_width: 390,
      default_height: 540,
    });
    win.set_titlebar(new Gtk.HeaderBar({ title: "OpenScribe", show_close_button: true }));
    const webview = new WebKit2.WebView();
    webview.get_settings().enable_developer_extras = true;
    attachExternalLinkHandler(webview, WebKit2);
    win.add(webview);
    win.connect("destroy", onClosed);
    win.show_all();
    return { win, webview };
  };
}

let active = null;
app.connect("command-line", (_app, cmdLine) => {
  const args = cmdLine.get_arguments();
  const targetUrl = args[1] || args[0] || ARGV[0];
  if (!active) active = createWindow(() => { active = null; });
  if (targetUrl && targetUrl.startsWith("http")) active.webview.load_uri(targetUrl);
  active.win.present();
  return 0;
});

System.exit(app.run([APP_ID, ...ARGV]));
