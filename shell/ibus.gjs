#!/usr/bin/env gjs -m
/**
 * OpenScribe dynamic IBus text-injection helper (Zero root, zero XML install, zero clipboard).
 * Registers a transient passthrough IBus.Engine (`layout="default"`) at runtime over the
 * session ibus-daemon and speaks simple NDJSON commands on stdin/stdout:
 *   -> { id, cmd: "activate" | "commit" | "deactivate" | "quit", text? }
 *   <- { ready: true | false } / { id, ok: true | false, ... }
 */
import Gio from "gi://Gio";
import GioUnix from "gi://GioUnix";
import GLib from "gi://GLib";
import GObject from "gi://GObject";
import System from "system";

const ENGINE_NAME = "openscribe-dictation";
const decoder = new TextDecoder();

function send(obj) {
  print(JSON.stringify(obj));
}

let IBus;
try {
  IBus = (await import("gi://IBus?version=1.0")).default;
} catch {
  send({ ready: false, reason: "gir_ibus_missing" });
  System.exit(0);
}

IBus.init();
const bus = new IBus.Bus();
if (!bus.is_connected()) {
  send({ ready: false, reason: "ibus_not_running" });
  System.exit(0);
}

const conn = bus.get_connection();
let engineInstance = null;
let focused = false;
let savedEngine = null;
let focusWaiters = [];

/**
 * Reads `org.freedesktop.IBus.GlobalEngine` directly over Gio.DBus, avoiding a
 * `transfer full` floating-ref finalization bug in GJS's `IBus.Bus.get_global_engine()`.
 */
function getGlobalEngineName() {
  try {
    const res = conn.call_sync(
      "org.freedesktop.IBus",
      "/org/freedesktop/IBus",
      "org.freedesktop.DBus.Properties",
      "Get",
      new GLib.Variant("(ss)", ["org.freedesktop.IBus", "GlobalEngine"]),
      null,
      Gio.DBusCallFlags.NONE,
      500,
      null,
    );
    const unpacked = res.recursiveUnpack();
    const desc = unpacked?.[0];
    return Array.isArray(desc) && typeof desc[2] === "string" && desc[2] ? desc[2] : null;
  } catch {
    return null;
  }
}

const OpenScribeEngine = GObject.registerClass(
  { GTypeName: "OpenScribeDictationEngine" },
  class OpenScribeEngine extends IBus.Engine {
    _init(props) {
      super._init(props);
      engineInstance = this;
    }

    vfunc_focus_in() {
      focused = true;
      for (const fn of focusWaiters.splice(0)) fn();
    }

    vfunc_focus_out() {
      focused = false;
    }

    vfunc_disable() {
      focused = false;
    }

    vfunc_process_key_event() {
      // Never intercept physical typing; pass all hardware keystrokes straight through.
      return false;
    }
  },
);

const factory = IBus.Factory.new(conn);
factory.add_engine(ENGINE_NAME, OpenScribeEngine.$gtype);

const component = IBus.Component.new(
  "dev.openscribe.IBus",
  "OpenScribe Dictation",
  "1.0",
  "MIT",
  "OpenScribe",
  "https://github.com/chuanqisun/openscribe",
  "",
  ENGINE_NAME,
);
component.add_engine(
  IBus.EngineDesc.new(
    ENGINE_NAME,
    "OpenScribe",
    "OpenScribe speech-to-text Unicode injector",
    "other",
    "MIT",
    "OpenScribe",
    "",
    "default", // Preserve user's active XKB keyboard layout untouched.
  ),
);

if (!bus.register_component(component)) {
  send({ ready: false, reason: "register_failed" });
  System.exit(0);
}

function setGlobalEngine(name, cb) {
  bus.set_global_engine_async(name, 1500, null, (b, res) => {
    try {
      cb(Boolean(b.set_global_engine_async_finish(res)));
    } catch {
      cb(false);
    }
  });
}

function waitForFocus(timeoutMs, cb) {
  if (engineInstance && focused) {
    cb(true);
    return;
  }
  let settled = false;
  const finish = (ok) => {
    if (settled) return;
    settled = true;
    cb(ok);
  };
  focusWaiters.push(() => finish(true));
  GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
    finish(Boolean(engineInstance && focused));
    return GLib.SOURCE_REMOVE;
  });
}

function activateEngine(cb) {
  const cur = getGlobalEngineName();
  if (cur && cur !== ENGINE_NAME) savedEngine = cur;

  if (cur === ENGINE_NAME && engineInstance && focused) {
    cb(true);
    return;
  }

  setGlobalEngine(ENGINE_NAME, (ok) => {
    if (!ok) {
      cb(false);
      return;
    }
    waitForFocus(100, (hasFocus) => cb(Boolean(engineInstance && hasFocus)));
  });
}

function restoreSavedEngine(cb) {
  const target = savedEngine;
  savedEngine = null;
  if (!target || target === ENGINE_NAME || getGlobalEngineName() !== ENGINE_NAME) {
    cb(true);
    return;
  }
  setGlobalEngine(target, cb);
}

function handleCommand(msg) {
  const id = msg.id;
  switch (msg.cmd) {
    case "activate":
      activateEngine((ok) => send({ id, ok, focused: Boolean(engineInstance && focused) }));
      return;

    case "commit": {
      const text = typeof msg.text === "string" ? msg.text : "";
      if (!text) {
        send({ id, ok: true });
        return;
      }
      const doCommit = () => {
        if (!engineInstance || !focused) {
          send({ id, ok: false, reason: "no_focus" });
          return;
        }
        engineInstance.commit_text(IBus.Text.new_from_string(text));
        send({ id, ok: true });
      };
      if (engineInstance && focused && getGlobalEngineName() === ENGINE_NAME) {
        doCommit();
      } else {
        activateEngine((ok) => {
          if (ok) doCommit();
          else send({ id, ok: false, reason: "activate_failed" });
        });
      }
      return;
    }

    case "deactivate":
      restoreSavedEngine((ok) => send({ id, ok }));
      return;

    case "quit":
      restoreSavedEngine(() => System.exit(0));
      return;

    default:
      send({ id, ok: false, reason: "unknown_cmd" });
  }
}

bus.connect("disconnected", () => System.exit(0));

const stdinStream = new Gio.DataInputStream({
  base_stream: new GioUnix.InputStream({ fd: 0, close_fd: false }),
});

function readNextLine() {
  stdinStream.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
    try {
      const [lineBytes] = stream.read_line_finish(res);
      if (lineBytes === null) {
        restoreSavedEngine(() => System.exit(0));
        return;
      }
      const raw = decoder.decode(lineBytes).trim();
      if (raw) {
        try {
          handleCommand(JSON.parse(raw));
        } catch {}
      }
      readNextLine();
    } catch {
      System.exit(0);
    }
  });
}

send({ ready: true });
readNextLine();
new GLib.MainLoop(null, false).run();
