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

function emit(obj) {
  print(JSON.stringify(obj));
}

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
let currentPaused = false;
let currentHandsFree = false;
let currentSpeakerMode = "everyone";
let currentLanguage = "en";
let currentSecondaryLanguage = "";
let currentMultilangMode = false;
let currentCommitStrategy = "turn_prediction";
let currentNoVerbatim = false;
let supportedLanguages = [{ code: "en", label: "English (en)" }];

let menuRevision = 1;
let lastActivationToken = "";
let menuRoot = { id: 0, props: ROOT_PROPS, children: [] };
let menuById = new Map();

function langLabel(code, emptyLabel) {
  if (!code) return emptyLabel;
  return supportedLanguages.find((l) => l.code === code)?.label ?? code;
}

function languageSummary() {
  const base = currentLanguage
    ? currentSecondaryLanguage
      ? `${currentLanguage.toUpperCase()} + ${currentSecondaryLanguage.toUpperCase()}`
      : currentLanguage.toUpperCase()
    : "Auto";
  return currentMultilangMode ? `${base} · Multi` : base;
}

function sepItem(id) {
  return { id, props: { type: V_SEP, visible: V_TRUE }, children: [] };
}

function actionItem(id, label, onClick, enabled = true) {
  return {
    id,
    onClick,
    props: {
      label: new GLib.Variant("s", label),
      enabled: enabled ? V_TRUE : V_FALSE,
      visible: V_TRUE,
    },
    children: [],
  };
}

function toggleItem(id, label, isRadio, checked, onClick, enabled = true) {
  return {
    id,
    onClick,
    props: {
      label: new GLib.Variant("s", label),
      "toggle-type": isRadio ? V_RADIO : V_CHECK,
      "toggle-state": checked ? V_ON : V_OFF,
      enabled: enabled ? V_TRUE : V_FALSE,
      visible: V_TRUE,
    },
    children: [],
  };
}

function submenuItem(id, label, children, enabled = true) {
  return {
    id,
    props: {
      label: new GLib.Variant("s", label),
      "children-display": V_SUBMENU,
      enabled: enabled ? V_TRUE : V_FALSE,
      visible: V_TRUE,
    },
    children,
  };
}

function emitDictationPatch(patch) {
  emit({ action: "update-dictation", patch });
}

function indexTree(node) {
  menuById.set(node.id, node);
  for (const child of node.children) indexTree(child);
}

function rebuildMenuItems() {
  const speakerLabel = SPEAKER_MODES.find((m) => m.mode === currentSpeakerMode)?.label ?? "Everyone";
  const flushShort = FLUSH_MODES.find((m) => m.strategy === currentCommitStrategy)?.short ?? "Turn Prediction";

  const primaryList = [...supportedLanguages];
  if (currentLanguage && !primaryList.some((l) => l.code === currentLanguage)) {
    primaryList.push({ code: currentLanguage, label: currentLanguage });
  }

  const secondaryList = supportedLanguages.filter((l) => l.code !== currentLanguage);
  if (
    currentSecondaryLanguage &&
    currentSecondaryLanguage !== currentLanguage &&
    !secondaryList.some((l) => l.code === currentSecondaryLanguage)
  ) {
    secondaryList.push({ code: currentSecondaryLanguage, label: currentSecondaryLanguage });
  }

  const primaryChildren = [
    toggleItem(100, "Auto-detect", true, currentLanguage === "", () =>
      emitDictationPatch({ language: "", secondaryLanguage: "" }),
    ),
    ...primaryList.map((lang, idx) =>
      toggleItem(101 + idx, lang.label, true, currentLanguage === lang.code, () =>
        emitDictationPatch({ language: lang.code }),
      ),
    ),
  ];

  const secondaryChildren = [
    toggleItem(200, "None", true, currentSecondaryLanguage === "", () =>
      emitDictationPatch({ secondaryLanguage: "" }),
    ),
    ...secondaryList.map((lang, idx) =>
      toggleItem(201 + idx, lang.label, true, currentSecondaryLanguage === lang.code, () =>
        emitDictationPatch({ secondaryLanguage: lang.code }),
      ),
    ),
  ];

  const hasPrimary = Boolean(currentLanguage);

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
      actionItem(
        2,
        currentHandsFree ? "Stop Listening (Esc)" : "Start Hands-Free Listening",
        () => emit({ action: "handsfree-toggle" }),
        !currentPaused,
      ),
      actionItem(
        3,
        currentPaused ? "Resume Dictation" : "Pause Dictation",
        () => emit({ action: "toggle-pause" }),
      ),
      sepItem(4),
      submenuItem(
        10,
        `Speakers: ${speakerLabel}`,
        SPEAKER_MODES.map(({ id, mode, label }) =>
          toggleItem(id, label, true, currentSpeakerMode === mode, () =>
            emitDictationPatch({ speakerMode: mode }),
          ),
        ),
      ),
      submenuItem(20, `Language: ${languageSummary()}`, [
        submenuItem(21, `Primary: ${langLabel(currentLanguage, "Auto-detect")}`, primaryChildren),
        submenuItem(
          22,
          `Secondary: ${hasPrimary ? langLabel(currentSecondaryLanguage, "None") : "None (auto)"}`,
          secondaryChildren,
          hasPrimary,
        ),
        sepItem(23),
        toggleItem(24, "Mid-sentence switching", false, currentMultilangMode, () =>
          emitDictationPatch({ multilangMode: !currentMultilangMode }),
        ),
      ]),
      submenuItem(
        30,
        `Flush Mode: ${flushShort}`,
        FLUSH_MODES.map(({ id, strategy, label }) =>
          toggleItem(id, label, true, currentCommitStrategy === strategy, () =>
            emitDictationPatch({ commitStrategy: strategy }),
          ),
        ),
      ),
      toggleItem(40, "Strip Fillers", false, currentNoVerbatim, () =>
        emitDictationPatch({ noVerbatim: !currentNoVerbatim }),
      ),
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
  const expand = depth < 0 || depth > 0;
  const nextDepth = depth < 0 ? -1 : depth - 1;
  const children = expand
    ? node.children.map((c) => new GLib.Variant("(ia{sv}av)", serializeNode(c, nextDepth)))
    : [];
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
    if (!node) return [menuRevision, [parentId, {}, []]];
    return [menuRevision, serializeNode(node, recursionDepth)];
  },

  GetGroupProperties(ids) {
    const out = [];
    for (const id of ids) {
      const node = menuById.get(id);
      if (node) out.push([id, node.props]);
    }
    return out;
  },

  GetProperty(id, name) {
    return menuById.get(id)?.props[name] ?? V_EMPTY;
  },

  Event(id, eventId) {
    if (eventId !== "clicked") return;
    menuById.get(id)?.onClick?.();
  },

  EventGroup(events) {
    for (const [id, eventId] of events) this.Event(id, eventId);
    return [];
  },

  AboutToShow() { return false; },
  AboutToShowGroup() { return [[], []]; },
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
      try { bus.call_finish(res); } catch {}
    },
  );
}

const watchId = Gio.bus_watch_name_on_connection(
  bus,
  "org.kde.StatusNotifierWatcher",
  Gio.BusNameWatcherFlags.NONE,
  registerWithWatcher,
  null,
);

const stdinStream = new Gio.DataInputStream({
  base_stream: new GioUnix.InputStream({ fd: 0, close_fd: false }),
});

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

    if (msg.type !== "state") return;

    let icon = "openscribe-idle";
    if (msg.paused) icon = "openscribe-paused";
    else if (msg.state === "committing") icon = "openscribe-committing";
    else if (msg.state === "handsfree_recording") icon = "openscribe-handsfree";
    else if (msg.state === "ptt_recording" || msg.state === "double_tap_wait") icon = "openscribe-ptt";
    else if (msg.error) icon = "openscribe-error";

    const nextLabel = msg.label || "";
    const nextPaused = Boolean(msg.paused);
    const nextHandsFree = msg.state === "handsfree_recording";
    const nextSpeakerMode = msg.speakerMode || currentSpeakerMode;
    const nextLanguage = typeof msg.language === "string" ? msg.language : currentLanguage;
    const nextSecondaryLanguage =
      typeof msg.secondaryLanguage === "string" ? msg.secondaryLanguage : currentSecondaryLanguage;
    const nextMultilangMode =
      typeof msg.multilangMode === "boolean" ? msg.multilangMode : currentMultilangMode;
    const nextCommitStrategy = msg.commitStrategy || currentCommitStrategy;
    const nextNoVerbatim =
      typeof msg.noVerbatim === "boolean" ? msg.noVerbatim : currentNoVerbatim;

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

    if (
      nextPaused !== currentPaused ||
      nextHandsFree !== currentHandsFree ||
      nextSpeakerMode !== currentSpeakerMode ||
      nextLanguage !== currentLanguage ||
      nextSecondaryLanguage !== currentSecondaryLanguage ||
      nextMultilangMode !== currentMultilangMode ||
      nextCommitStrategy !== currentCommitStrategy ||
      nextNoVerbatim !== currentNoVerbatim
    ) {
      currentPaused = nextPaused;
      currentHandsFree = nextHandsFree;
      currentSpeakerMode = nextSpeakerMode;
      currentLanguage = nextLanguage;
      currentSecondaryLanguage = nextSecondaryLanguage;
      currentMultilangMode = nextMultilangMode;
      currentCommitStrategy = nextCommitStrategy;
      currentNoVerbatim = nextNoVerbatim;
      notifyMenuChanged();
    }
  } catch {}
}

readNextLine();
loop.run();

Gio.bus_unwatch_name(watchId);
sniExport.unexport();
menuExport.unexport();
