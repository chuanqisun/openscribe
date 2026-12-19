#!/usr/bin/env gjs -m
/**
 * OpenScribe modern pure-D-Bus System Tray helper (Zero GTK3, Zero deprecated libayatana).
 *
 * Implements `org.kde.StatusNotifierItem` + `com.canonical.dbusmenu` directly over
 * Session D-Bus via `Gio.DBusExportedObject`:
 *   - Works natively on Ubuntu GNOME 50 (`ubuntu-appindicators@ubuntu.com`),
 *     KDE Plasma 6, Sway/Waybar, Hyprland, and COSMIC.
 *   - Zero deprecation warnings, ~33 MB RSS, auto re-registers if shell restarts.
 *   - Supports SVG icon theme swaps, `XAyatanaLabel` live top-bar status text,
 *     middle-click Pause/Resume (`SecondaryActivate`), and Wayland
 *     `ProvideXdgActivationToken` so opening the Mini UI raises focus cleanly.
 */
import Gio from "gi://Gio";
import GioUnix from "gi://GioUnix";
import GLib from "gi://GLib";

const iconDir = ARGV[0] || "";
const loop = new GLib.MainLoop(null, false);

function emit(obj) {
  print(JSON.stringify(obj));
}

// Intentionally omit `Activate` so single left-click on Ubuntu AppIndicators opens
// the menu immediately (0 ms delay) without waiting for a double-click timeout.
const SNI_XML = `
<node>
  <interface name="org.kde.StatusNotifierItem">
    <property name="Category" type="s" access="read"/>
    <property name="Id" type="s" access="read"/>
    <property name="Title" type="s" access="read"/>
    <property name="Status" type="s" access="read"/>
    <property name="WindowId" type="i" access="read"/>
    <property name="IconThemePath" type="s" access="read"/>
    <property name="Menu" type="o" access="read"/>
    <property name="ItemIsMenu" type="b" access="read"/>
    <property name="IconName" type="s" access="read"/>
    <property name="IconPixmap" type="a(iiay)" access="read"/>
    <property name="OverlayIconName" type="s" access="read"/>
    <property name="OverlayIconPixmap" type="a(iiay)" access="read"/>
    <property name="AttentionIconName" type="s" access="read"/>
    <property name="AttentionIconPixmap" type="a(iiay)" access="read"/>
    <property name="AttentionMovieName" type="s" access="read"/>
    <property name="XAyatanaLabel" type="s" access="read"/>
    <property name="XAyatanaLabelGuide" type="s" access="read"/>
    <method name="ContextMenu">
      <arg name="x" type="i" direction="in"/>
      <arg name="y" type="i" direction="in"/>
    </method>
    <method name="ProvideXdgActivationToken">
      <arg name="token" type="s" direction="in"/>
    </method>
    <method name="SecondaryActivate">
      <arg name="x" type="i" direction="in"/>
      <arg name="y" type="i" direction="in"/>
    </method>
    <method name="XAyatanaSecondaryActivate">
      <arg name="timestamp" type="u" direction="in"/>
    </method>
    <method name="Scroll">
      <arg name="delta" type="i" direction="in"/>
      <arg name="orientation" type="s" direction="in"/>
    </method>
    <signal name="NewTitle"/>
    <signal name="NewIcon"/>
    <signal name="NewStatus">
      <arg name="status" type="s"/>
    </signal>
    <signal name="NewIconThemePath">
      <arg name="icon_theme_path" type="s"/>
    </signal>
    <signal name="XAyatanaNewLabel">
      <arg name="label" type="s"/>
      <arg name="guide" type="s"/>
    </signal>
  </interface>
</node>`;

const MENU_XML = `
<node>
  <interface name="com.canonical.dbusmenu">
    <property name="Version" type="u" access="read"/>
    <property name="TextDirection" type="s" access="read"/>
    <property name="Status" type="s" access="read"/>
    <property name="IconThemePath" type="as" access="read"/>
    <method name="GetLayout">
      <arg type="i" name="parentId" direction="in"/>
      <arg type="i" name="recursionDepth" direction="in"/>
      <arg type="as" name="propertyNames" direction="in"/>
      <arg type="u" name="revision" direction="out"/>
      <arg type="(ia{sv}av)" name="layout" direction="out"/>
    </method>
    <method name="GetGroupProperties">
      <arg type="ai" name="ids" direction="in"/>
      <arg type="as" name="propertyNames" direction="in"/>
      <arg type="a(ia{sv})" name="properties" direction="out"/>
    </method>
    <method name="GetProperty">
      <arg type="i" name="id" direction="in"/>
      <arg type="s" name="name" direction="in"/>
      <arg type="v" name="value" direction="out"/>
    </method>
    <method name="Event">
      <arg type="i" name="id" direction="in"/>
      <arg type="s" name="eventId" direction="in"/>
      <arg type="v" name="data" direction="in"/>
      <arg type="u" name="timestamp" direction="in"/>
    </method>
    <method name="EventGroup">
      <arg type="a(isvu)" name="events" direction="in"/>
      <arg type="ai" name="idErrors" direction="out"/>
    </method>
    <method name="AboutToShow">
      <arg type="i" name="id" direction="in"/>
      <arg type="b" name="needUpdate" direction="out"/>
    </method>
    <method name="AboutToShowGroup">
      <arg type="ai" name="ids" direction="in"/>
      <arg type="ai" name="updatesNeeded" direction="out"/>
      <arg type="ai" name="idErrors" direction="out"/>
    </method>
    <signal name="ItemsPropertiesUpdated">
      <arg type="a(ia{sv})" name="updatedProps"/>
      <arg type="a(ias)" name="removedProps"/>
    </signal>
    <signal name="LayoutUpdated">
      <arg type="u" name="revision"/>
      <arg type="i" name="parent"/>
    </signal>
  </interface>
</node>`;

let currentIcon = "openscribe-idle";
let currentLabel = "";
let currentPaused = false;
let currentHandsFree = false;
let menuRevision = 1;
let lastActivationToken = "";

function buildMenuItems() {
  return [
    {
      id: 1,
      action: "open-ui",
      props: {
        label: new GLib.Variant("s", "Open OpenScribe…"),
        enabled: new GLib.Variant("b", true),
        visible: new GLib.Variant("b", true),
      },
    },
    {
      id: 2,
      action: "handsfree-toggle",
      props: {
        label: new GLib.Variant(
          "s",
          currentHandsFree ? "Stop Listening (Esc)" : "Start Hands-Free Listening",
        ),
        enabled: new GLib.Variant("b", !currentPaused),
        visible: new GLib.Variant("b", true),
      },
    },
    {
      id: 3,
      action: "toggle-pause",
      props: {
        label: new GLib.Variant("s", currentPaused ? "Resume Dictation" : "Pause Dictation"),
        enabled: new GLib.Variant("b", true),
        visible: new GLib.Variant("b", true),
      },
    },
    {
      id: 4,
      action: null,
      props: {
        type: new GLib.Variant("s", "separator"),
        visible: new GLib.Variant("b", true),
      },
    },
    {
      id: 5,
      action: "quit",
      props: {
        label: new GLib.Variant("s", "Quit OpenScribe"),
        enabled: new GLib.Variant("b", true),
        visible: new GLib.Variant("b", true),
      },
    },
  ];
}

const sniImpl = {
  get Category() { return "ApplicationStatus"; },
  get Id() { return "openscribe-dictation"; },
  get Title() { return "OpenScribe"; },
  get Status() { return "Active"; },
  get WindowId() { return 0; },
  get IconThemePath() { return iconDir; },
  get Menu() { return "/MenuBar"; },
  get ItemIsMenu() { return false; },
  get IconName() { return currentIcon; },
  get IconPixmap() { return []; },
  get OverlayIconName() { return ""; },
  get OverlayIconPixmap() { return []; },
  get AttentionIconName() { return ""; },
  get AttentionIconPixmap() { return []; },
  get AttentionMovieName() { return ""; },
  get XAyatanaLabel() { return currentLabel; },
  get XAyatanaLabelGuide() { return ""; },

  ContextMenu(_x, _y) {},
  ProvideXdgActivationToken(token) {
    lastActivationToken = token || "";
  },
  SecondaryActivate(_x, _y) {
    emit({ action: "toggle-pause" });
  },
  XAyatanaSecondaryActivate(_ts) {
    emit({ action: "toggle-pause" });
  },
  Scroll(_delta, _orientation) {},
};

const menuImpl = {
  get Version() { return 3; },
  get TextDirection() { return "ltr"; },
  get Status() { return "normal"; },
  get IconThemePath() { return iconDir ? [iconDir] : []; },

  GetLayout(parentId, _depth, _propNames) {
    const items = buildMenuItems();
    if (parentId !== 0) {
      const found = items.find((i) => i.id === parentId);
      return [menuRevision, [parentId, found ? found.props : {}, []]];
    }
    const children = items.map(
      (item) => new GLib.Variant("(ia{sv}av)", [item.id, item.props, []]),
    );
    const rootProps = {
      "children-display": new GLib.Variant("s", "submenu"),
    };
    return [menuRevision, [0, rootProps, children]];
  },

  GetGroupProperties(ids, _propNames) {
    const items = buildMenuItems();
    const result = [];
    for (const id of ids) {
      const found = items.find((i) => i.id === id);
      if (found) result.push([id, found.props]);
    }
    return result;
  },

  GetProperty(id, name) {
    const found = buildMenuItems().find((i) => i.id === id);
    return found?.props[name] ?? new GLib.Variant("s", "");
  },

  Event(id, eventId, _data, _ts) {
    if (eventId !== "clicked") return;
    const found = buildMenuItems().find((i) => i.id === id);
    if (!found?.action) return;
    const payload = { action: found.action };
    if (found.action === "open-ui" && lastActivationToken) {
      payload.activationToken = lastActivationToken;
      lastActivationToken = "";
    }
    emit(payload);
    if (found.action === "quit") {
      loop.quit();
    }
  },

  EventGroup(events) {
    for (const [id, eventId, data, ts] of events) {
      this.Event(id, eventId, data, ts);
    }
    return [];
  },

  AboutToShow(_id) {
    return false;
  },

  AboutToShowGroup(_ids) {
    return [[], []];
  },
};

const bus = Gio.DBus.session;
const sniExport = Gio.DBusExportedObject.wrapJSObject(SNI_XML, sniImpl);
const menuExport = Gio.DBusExportedObject.wrapJSObject(MENU_XML, menuImpl);

sniExport.export(bus, "/StatusNotifierItem");
menuExport.export(bus, "/MenuBar");

function registerWithWatcher() {
  bus.call(
    "org.kde.StatusNotifierWatcher",
    "/StatusNotifierWatcher",
    "org.kde.StatusNotifierWatcher",
    "RegisterStatusNotifierItem",
    new GLib.Variant("(s)", ["/StatusNotifierItem"]),
    null,
    Gio.DBusCallFlags.NONE,
    -1,
    null,
    (_conn, res) => {
      try {
        bus.call_finish(res);
      } catch {
        // Tray host might not be running (headless / minimal WM)
      }
    },
  );
}

// Auto-register now AND re-register automatically if GNOME Shell / tray host restarts!
const watchId = Gio.bus_watch_name_on_connection(
  bus,
  "org.kde.StatusNotifierWatcher",
  Gio.BusNameWatcherFlags.NONE,
  () => registerWithWatcher(),
  null,
);

const stdinStream = new Gio.DataInputStream({
  base_stream: new GioUnix.InputStream({ fd: 0, close_fd: false }),
});

function readNextLine() {
  stdinStream.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
    try {
      const [lineBytes] = stream.read_line_finish(res);
      if (lineBytes === null) {
        loop.quit();
        return;
      }
      const text = new TextDecoder().decode(lineBytes).trim();
      if (text) handleDaemonMessage(text);
      readNextLine();
    } catch {
      loop.quit();
    }
  });
}

function handleDaemonMessage(raw) {
  try {
    const msg = JSON.parse(raw);
    if (msg.type !== "state") return;

    let icon = "openscribe-idle";
    if (msg.paused) icon = "openscribe-paused";
    else if (msg.state === "committing") icon = "openscribe-committing";
    else if (msg.state === "handsfree_recording") icon = "openscribe-handsfree";
    else if (msg.state === "ptt_recording" || msg.state === "double_tap_wait") {
      icon = "openscribe-ptt";
    } else if (msg.error) {
      icon = "openscribe-error";
    }

    const nextLabel = msg.label || "";
    const nextPaused = Boolean(msg.paused);
    const nextHandsFree = msg.state === "handsfree_recording";

    if (icon !== currentIcon) {
      currentIcon = icon;
      sniExport.emit_property_changed("IconName", new GLib.Variant("s", currentIcon));
      sniExport.emit_signal("NewIcon", null);
    }

    if (nextLabel !== currentLabel) {
      currentLabel = nextLabel;
      sniExport.emit_property_changed("XAyatanaLabel", new GLib.Variant("s", currentLabel));
      sniExport.emit_signal("XAyatanaNewLabel", new GLib.Variant("(ss)", [currentLabel, ""]));
    }

    if (nextPaused !== currentPaused || nextHandsFree !== currentHandsFree) {
      currentPaused = nextPaused;
      currentHandsFree = nextHandsFree;
      menuRevision++;
      menuExport.emit_signal("LayoutUpdated", new GLib.Variant("(ui)", [menuRevision, 0]));
    }
  } catch {
    // Ignore malformed messages
  }
}

readNextLine();
loop.run();

Gio.bus_unwatch_name(watchId);
sniExport.unexport();
menuExport.unexport();
