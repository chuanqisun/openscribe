#!/usr/bin/env gjs -m
/**
 * OpenScribe pure-D-Bus System Tray helper (Zero GTK3, Zero deprecated libayatana).
 * Exports `org.kde.StatusNotifierItem` + `com.canonical.dbusmenu` (with nested submenus)
 * over Session D-Bus.
 */
import Gio from "gi://Gio";
import GioUnix from "gi://GioUnix";
import GLib from "gi://GLib";

const iconDir = ARGV[0] || "";
const loop = new GLib.MainLoop(null, false);
const decoder = new TextDecoder();

const V_TRUE = new GLib.Variant("b", true);
const V_FALSE = new GLib.Variant("b", false);
const V_SEP = new GLib.Variant("s", "separator");
const V_SUBMENU = new GLib.Variant("s", "submenu");
const V_RADIO = new GLib.Variant("s", "radio");
const V_CHECK = new GLib.Variant("s", "checkmark");
const V_ON = new GLib.Variant("i", 1);
const V_OFF = new GLib.Variant("i", 0);
const V_EMPTY = new GLib.Variant("s", "");
const ROOT_PROPS = { "children-display": V_SUBMENU };

const SPEAKER_MODES = [
  { id: 11, mode: "only_me", label: "Only me" },
  { id: 12, mode: "everyone", label: "Everyone" },
  { id: 13, mode: "everyone_with_names", label: "Everyone + Names" },
];

const FLUSH_MODES = [
  { id: 31, strategy: "turn_prediction", label: "Turn Prediction (live)", short: "Turn Prediction" },
  { id: 32, strategy: "vad", label: "VAD Silence (live)", short: "VAD Silence" },
  { id: 33, strategy: "manual", label: "Manual (on stop)", short: "Manual" },
];

const emit = (obj) => print(JSON.stringify(obj));
const emitPatch = (patch) => emit({ action: "update-dictation", patch });

// Omit `Activate` so single left-click on Ubuntu AppIndicators opens the menu with 0 ms delay.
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
    <method name="ContextMenu"><arg name="x" type="i" direction="in"/><arg name="y" type="i" direction="in"/></method>
    <method name="ProvideXdgActivationToken"><arg name="token" type="s" direction="in"/></method>
    <method name="SecondaryActivate"><arg name="x" type="i" direction="in"/><arg name="y" type="i" direction="in"/></method>
    <method name="XAyatanaSecondaryActivate"><arg name="timestamp" type="u" direction="in"/></method>
    <method name="Scroll"><arg name="delta" type="i" direction="in"/><arg name="orientation" type="s" direction="in"/></method>
    <signal name="NewTitle"/>
    <signal name="NewIcon"/>
    <signal name="NewStatus"><arg name="status" type="s"/></signal>
    <signal name="NewIconThemePath"><arg name="icon_theme_path" type="s"/></signal>
    <signal name="XAyatanaNewLabel"><arg name="label" type="s"/><arg name="guide" type="s"/></signal>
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
let supportedLanguages = [{ code: "en", label: "English (en)" }];
let audioDevices = [];
let lastDeviceRefreshUs = 0;
let menuState = {
  paused: false,
  handsFree: false,
  deviceId: "default",
  speakerMode: "only_me",
  language: "en",
  secondaryLanguage: "",
  multilangMode: false,
  commitStrategy: "turn_prediction",
  noVerbatim: true,
};
let lastMenuKey = JSON.stringify(menuState);
let menuRevision = 1;
let lastActivationToken = "";
let menuRoot = { id: 0, props: ROOT_PROPS, children: [] };
let menuById = new Map();

const langLabel = (code, emptyLabel) =>
  !code ? emptyLabel : (supportedLanguages.find((l) => l.code === code)?.label ?? code);

function languageSummary() {
  const { language, secondaryLanguage, multilangMode } = menuState;
  const base = language
    ? secondaryLanguage
      ? `${language.toUpperCase()} + ${secondaryLanguage.toUpperCase()}`
      : language.toUpperCase()
    : "Auto";
  return multilangMode ? `${base} · Multi` : base;
}

function micSummary() {
  const id = menuState.deviceId || "default";
  if (id === "default") return "Default";
  const label = audioDevices.find((d) => d.id === id)?.label ?? id;
  return label.length > 26 ? `${label.slice(0, 25)}…` : label;
}

function requestDeviceRefresh() {
  const now = GLib.get_monotonic_time();
  if (now - lastDeviceRefreshUs < 500_000) return;
  lastDeviceRefreshUs = now;
  emit({ action: "refresh-devices" });
}

const sepItem = (id) => ({ id, props: { type: V_SEP, visible: V_TRUE }, children: [] });

const makeItem = (id, label, extraProps, onClick, children = [], enabled = true) => ({
  id,
  onClick,
  props: { label: new GLib.Variant("s", label), enabled: enabled ? V_TRUE : V_FALSE, visible: V_TRUE, ...extraProps },
  children,
});

const actionItem = (id, label, onClick, enabled = true) =>
  makeItem(id, label, {}, onClick, [], enabled);

const toggleItem = (id, label, isRadio, checked, onClick, enabled = true) =>
  makeItem(id, label, { "toggle-type": isRadio ? V_RADIO : V_CHECK, "toggle-state": checked ? V_ON : V_OFF }, onClick, [], enabled);

const submenuItem = (id, label, children, enabled = true) =>
  makeItem(id, label, { "children-display": V_SUBMENU }, null, children, enabled);

function buildRadioList(baseId, emptyValue, emptyLabel, entries, selected, onPick, missingLabel = (v) => v) {
  const list = [...entries];
  if (selected && selected !== emptyValue && !list.some(([v]) => v === selected)) {
    list.push([selected, missingLabel(selected)]);
  }
  return [
    toggleItem(baseId, emptyLabel, true, !selected || selected === emptyValue, () => onPick(emptyValue)),
    ...list.map(([v, label], i) => toggleItem(baseId + 1 + i, label, true, selected === v, () => onPick(v))),
  ];
}

function indexTree(node) {
  menuById.set(node.id, node);
  for (const child of node.children) indexTree(child);
}

function rebuildMenuItems() {
  const s = menuState;
  const speakerLabel = SPEAKER_MODES.find((m) => m.mode === s.speakerMode)?.label ?? "Only me";
  const flushShort = FLUSH_MODES.find((m) => m.strategy === s.commitStrategy)?.short ?? "Turn Prediction";
  const hasPrimary = Boolean(s.language);

  menuRoot = {
    id: 0,
    props: ROOT_PROPS,
    children: [
      actionItem(1, "Open OpenScribe…", () => {
        const payload = { action: "open-ui" };
        if (lastActivationToken) {
          payload.activationToken = lastActivationToken;
          lastActivationToken = "";
        }
        emit(payload);
      }),
      actionItem(2, s.handsFree ? "Stop Listening (Esc)" : "Start Hands-Free Listening", () => emit({ action: "handsfree-toggle" }), !s.paused),
      actionItem(3, s.paused ? "Resume Dictation" : "Pause Dictation", () => emit({ action: "toggle-pause" })),
      sepItem(4),
      submenuItem(45, `Mic: ${micSummary()}`, buildRadioList(
        300, "default", "System Default",
        audioDevices.map((d) => [d.id, d.isDefault ? `${d.label} (Default)` : d.label]),
        s.deviceId, (deviceId) => emitPatch({ deviceId }), (id) => `${id} (disconnected)`,
      )),
      submenuItem(
        10,
        `Speakers: ${speakerLabel}`,
        SPEAKER_MODES.map(({ id, mode, label }) =>
          toggleItem(id, label, true, s.speakerMode === mode, () => emitPatch({ speakerMode: mode })),
        ),
      ),
      submenuItem(20, `Language: ${languageSummary()}`, [
        submenuItem(21, `Primary: ${langLabel(s.language, "Auto-detect")}`, buildRadioList(
          100, "", "Auto-detect",
          supportedLanguages.map((l) => [l.code, l.label]),
          s.language, (code) => emitPatch(code ? { language: code } : { language: "", secondaryLanguage: "" }),
        )),
        submenuItem(22, `Secondary: ${hasPrimary ? langLabel(s.secondaryLanguage, "None") : "None (auto)"}`, buildRadioList(
          200, "", "None",
          supportedLanguages.filter((l) => l.code !== s.language).map((l) => [l.code, l.label]),
          hasPrimary && s.secondaryLanguage !== s.language ? s.secondaryLanguage : "",
          (code) => emitPatch({ secondaryLanguage: code }),
        ), hasPrimary),
        sepItem(23),
        toggleItem(24, "Mid-sentence switching", false, s.multilangMode, () =>
          emitPatch({ multilangMode: !s.multilangMode }),
        ),
      ]),
      submenuItem(
        30,
        `Flush Mode: ${flushShort}`,
        FLUSH_MODES.map(({ id, strategy, label }) =>
          toggleItem(id, label, true, s.commitStrategy === strategy, () => emitPatch({ commitStrategy: strategy })),
        ),
      ),
      submenuItem(40, `Fillers: ${s.noVerbatim ? "Strip" : "Verbatim"}`, [
        toggleItem(41, "Strip", true, s.noVerbatim, () => emitPatch({ noVerbatim: true })),
        toggleItem(42, "Verbatim", true, !s.noVerbatim, () => emitPatch({ noVerbatim: false })),
      ]),
      sepItem(49),
      actionItem(5, "Quit OpenScribe", () => {
        emit({ action: "quit" });
        loop.quit();
      }),
    ],
  };

  menuById = new Map();
  indexTree(menuRoot);
}
rebuildMenuItems();

function serializeNode(node, depth) {
  const nextDepth = depth < 0 ? -1 : depth - 1;
  const children =
    depth !== 0 ? node.children.map((c) => new GLib.Variant("(ia{sv}av)", serializeNode(c, nextDepth))) : [];
  return [node.id, node.props, children];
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
  ContextMenu() {},
  ProvideXdgActivationToken(token) { lastActivationToken = token || ""; },
  SecondaryActivate() { emit({ action: "toggle-pause" }); },
  XAyatanaSecondaryActivate() { emit({ action: "toggle-pause" }); },
  Scroll() {},
};

const menuImpl = {
  get Version() { return 3; },
  get TextDirection() { return "ltr"; },
  get Status() { return "normal"; },
  get IconThemePath() { return iconDir ? [iconDir] : []; },
  GetLayout(parentId, recursionDepth) {
    const node = menuById.get(parentId);
    return [menuRevision, node ? serializeNode(node, recursionDepth) : [parentId, {}, []]];
  },
  GetGroupProperties(ids) {
    return ids.map((id) => [id, menuById.get(id)?.props]).filter(([, props]) => Boolean(props));
  },
  GetProperty(id, name) { return menuById.get(id)?.props[name] ?? V_EMPTY; },
  Event(id, eventId) {
    if (eventId === "clicked") menuById.get(id)?.onClick?.();
    else if (eventId === "opened" && (id === 0 || id === 45)) requestDeviceRefresh();
  },
  EventGroup(events) {
    for (const [id, eventId] of events) this.Event(id, eventId);
    return [];
  },
  AboutToShow(id) {
    if (id === 0 || id === 45) requestDeviceRefresh();
    return false;
  },
  AboutToShowGroup(ids) {
    if (ids.includes(0) || ids.includes(45)) requestDeviceRefresh();
    return [[], []];
  },
};

const bus = Gio.DBus.session;
const sniExport = Gio.DBusExportedObject.wrapJSObject(SNI_XML, sniImpl);
const menuExport = Gio.DBusExportedObject.wrapJSObject(MENU_XML, menuImpl);

sniExport.export(bus, "/StatusNotifierItem");
menuExport.export(bus, "/MenuBar");

const watchId = Gio.bus_watch_name_on_connection(
  bus,
  "org.kde.StatusNotifierWatcher",
  Gio.BusNameWatcherFlags.NONE,
  () => {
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
      (_conn, res) => { try { bus.call_finish(res); } catch {} },
    );
  },
  null,
);

const stdinStream = new Gio.DataInputStream({
  base_stream: new GioUnix.InputStream({ fd: 0, close_fd: false }),
});

function notifyMenuChanged() {
  rebuildMenuItems();
  menuRevision++;
  menuExport.emit_signal("LayoutUpdated", new GLib.Variant("(ui)", [menuRevision, 0]));
}

function handleDaemonMessage(raw) {
  try {
    const msg = JSON.parse(raw);
    if (msg.type === "init" && Array.isArray(msg.languages) && msg.languages.length > 0) {
      supportedLanguages = msg.languages.filter((l) => l && typeof l.code === "string" && typeof l.label === "string");
      notifyMenuChanged();
      return;
    }
    if (msg.type === "devices" && Array.isArray(msg.devices)) {
      audioDevices = msg.devices.filter((d) => d && typeof d.id === "string" && typeof d.label === "string");
      notifyMenuChanged();
      return;
    }
    if (msg.type !== "state") return;

    const icon = msg.paused
      ? "openscribe-paused"
      : msg.state === "committing"
        ? "openscribe-committing"
        : msg.state === "handsfree_recording"
          ? "openscribe-handsfree"
          : msg.state === "ptt_recording"
            ? "openscribe-ptt"
            : msg.error
              ? "openscribe-error"
              : "openscribe-idle";

    if (icon !== currentIcon) {
      currentIcon = icon;
      sniExport.emit_property_changed("IconName", new GLib.Variant("s", currentIcon));
      sniExport.emit_signal("NewIcon", null);
    }

    const nextLabel = msg.label || "";
    if (nextLabel !== currentLabel) {
      currentLabel = nextLabel;
      sniExport.emit_property_changed("XAyatanaLabel", new GLib.Variant("s", currentLabel));
      sniExport.emit_signal("XAyatanaNewLabel", new GLib.Variant("(ss)", [currentLabel, ""]));
    }

    const nextState = {
      paused: Boolean(msg.paused),
      handsFree: msg.state === "handsfree_recording",
      deviceId: typeof msg.deviceId === "string" && msg.deviceId ? msg.deviceId : menuState.deviceId,
      speakerMode: msg.speakerMode || menuState.speakerMode,
      language: typeof msg.language === "string" ? msg.language : menuState.language,
      secondaryLanguage: typeof msg.secondaryLanguage === "string" ? msg.secondaryLanguage : menuState.secondaryLanguage,
      multilangMode: typeof msg.multilangMode === "boolean" ? msg.multilangMode : menuState.multilangMode,
      commitStrategy: msg.commitStrategy || menuState.commitStrategy,
      noVerbatim: typeof msg.noVerbatim === "boolean" ? msg.noVerbatim : menuState.noVerbatim,
    };
    const nextKey = JSON.stringify(nextState);
    if (nextKey !== lastMenuKey) {
      menuState = nextState;
      lastMenuKey = nextKey;
      notifyMenuChanged();
    }
  } catch {}
}

function readNextLine() {
  stdinStream.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
    try {
      const [lineBytes] = stream.read_line_finish(res);
      if (lineBytes === null) { loop.quit(); return; }
      const text = decoder.decode(lineBytes).trim();
      if (text) handleDaemonMessage(text);
      readNextLine();
    } catch {
      loop.quit();
    }
  });
}

readNextLine();
loop.run();

Gio.bus_unwatch_name(watchId);
sniExport.unexport();
menuExport.unexport();
