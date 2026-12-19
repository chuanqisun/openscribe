#!/usr/bin/env gjs -m
/**
 * OpenScribe single-instance, on-demand WebKitGTK mini-window launcher.
 * - Spawns in ~42 ms; exits completely on window close (0 MB idle WebKit RAM).
 * - Uses GTK's native D-Bus single-instance Application (`HANDLES_COMMAND_LINE`):
 *   invoking again when already open navigates/refreshes and raises the single window
 *   instead of ever spawning duplicate windows!
 * - Modern GNOME 50 first: probes WebKit 6.0 BEFORE loading Gtk so we never
 *   trigger a Gtk 4.0 vs Gtk 3.0 GI collision.
 */
import System from "system";

if (!ARGV[0]) {
  printerr("Usage: gjs -m shell/webview.gjs <http://127.0.0.1:port/?token=...>");
  System.exit(1);
}

// CRITICAL: Probe WebKit 6.0 BEFORE importing Gtk 4.0!
let WebKit6 = null;
try {
  WebKit6 = (await import("gi://WebKit?version=6.0")).default;
} catch {
  WebKit6 = null;
}

if (WebKit6) {
  const { default: Gio } = await import("gi://Gio");
  const { default: Gtk } = await import("gi://Gtk?version=4.0");
  const { default: Adw } = await import("gi://Adw?version=1");

  let win = null;
  let webview = null;

  const app = new Adw.Application({
    application_id: "dev.openscribe.MiniUI",
    flags: Gio.ApplicationFlags.HANDLES_COMMAND_LINE,
  });

  app.connect("command-line", (_app, cmdLine) => {
    const args = cmdLine.get_arguments();
    const targetUrl = args[1] || args[0] || ARGV[0];

    if (!win) {
      Adw.StyleManager.get_default().set_color_scheme(Adw.ColorScheme.PREFER_DARK);
      win = new Adw.ApplicationWindow({
        application: app,
        title: "OpenScribe",
        default_width: 390,
        default_height: 440,
      });

      const toolbarView = new Adw.ToolbarView();
      toolbarView.add_top_bar(new Adw.HeaderBar());

      webview = new WebKit6.WebView();
      webview.vexpand = true;
      webview.hexpand = true;
      webview.get_settings().enable_developer_extras = true;

      toolbarView.set_content(webview);
      win.set_content(toolbarView);
      win.connect("close-request", () => {
        win = null;
        webview = null;
        return false;
      });
    }

    if (targetUrl && targetUrl.startsWith("http")) {
      webview.load_uri(targetUrl);
    }
    win.present();
    return 0;
  });

  System.exit(app.run(["openscribe-ui", ...ARGV]));
} else {
  const { default: Gio } = await import("gi://Gio");
  const { default: Gtk } = await import("gi://Gtk?version=3.0");
  const { default: WebKit2 } = await import("gi://WebKit2?version=4.1");

  let win = null;
  let webview = null;

  const app = new Gtk.Application({
    application_id: "dev.openscribe.MiniUI",
    flags: Gio.ApplicationFlags.HANDLES_COMMAND_LINE,
  });

  app.connect("command-line", (_app, cmdLine) => {
    const args = cmdLine.get_arguments();
    const targetUrl = args[1] || args[0] || ARGV[0];

    if (!win) {
      const gtkSettings = Gtk.Settings.get_default();
      if (gtkSettings) {
        gtkSettings.gtk_application_prefer_dark_theme = true;
      }

      win = new Gtk.ApplicationWindow({
        application: app,
        title: "OpenScribe",
        default_width: 390,
        default_height: 440,
      });

      const header = new Gtk.HeaderBar({
        title: "OpenScribe",
        show_close_button: true,
      });
      win.set_titlebar(header);

      webview = new WebKit2.WebView();
      webview.get_settings().enable_developer_extras = true;
      win.add(webview);
      win.connect("destroy", () => {
        win = null;
        webview = null;
      });
      win.show_all();
    }

    if (targetUrl && targetUrl.startsWith("http")) {
      webview.load_uri(targetUrl);
    }
    win.present();
    return 0;
  });

  System.exit(app.run(["openscribe-ui", ...ARGV]));
}
