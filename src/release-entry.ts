#!/usr/bin/env bun
/**
 * Release single-executable entry point (compiled via `bun build --compile`).
 * Embeds all native/GJS/icon/script runtime helpers directly into the ELF binary
 * so `openscribe` ships as a truly self-contained single executable.
 */
import inputdBin from "../dist/openscribe-inputd" with { type: "file" };
import ibusGjs from "../shell/ibus.gjs" with { type: "file" };
import trayGjs from "../shell/tray.gjs" with { type: "file" };
import webviewGjs from "../shell/webview.gjs" with { type: "file" };
import osdMetadata from "../shell/gnome-osd/metadata.json" with { type: "file" };
// @ts-ignore Bun `with { type: "file" }` returns a string path (TS 5.x resolves `.js` files before ambient wildcards)
import osdExtension from "../shell/gnome-osd/extension.js" with { type: "file" };
// @ts-ignore Bun `with { type: "file" }` returns a string path
import osdJs from "../shell/gnome-osd/osd.js" with { type: "file" };
import osdCss from "../shell/gnome-osd/stylesheet.css" with { type: "file" };
import iconLogo from "../assets/icons/openscribe.svg" with { type: "file" };
import iconIdle from "../assets/icons/openscribe-idle.svg" with { type: "file" };
import iconPtt from "../assets/icons/openscribe-ptt.svg" with { type: "file" };
import iconHandsfree from "../assets/icons/openscribe-handsfree.svg" with { type: "file" };
import iconCommitting from "../assets/icons/openscribe-committing.svg" with { type: "file" };
import iconPaused from "../assets/icons/openscribe-paused.svg" with { type: "file" };
import iconError from "../assets/icons/openscribe-error.svg" with { type: "file" };
import scriptInstallInput from "../scripts/install-input-access.sh" with { type: "file" };
import scriptUninstallInput from "../scripts/uninstall-input-access.sh" with { type: "file" };
import scriptInstallOsd from "../scripts/install-gnome-osd.sh" with { type: "file" };
import scriptUninstallOsd from "../scripts/uninstall-gnome-osd.sh" with { type: "file" };

import { registerEmbeddedAssets } from "./core/runtime.ts";
import { runDaemonCli } from "./daemon.ts";

registerEmbeddedAssets([
  { relPath: "dist/openscribe-inputd", embeddedPath: inputdBin, executable: true },
  { relPath: "shell/ibus.gjs", embeddedPath: ibusGjs, executable: true },
  { relPath: "shell/tray.gjs", embeddedPath: trayGjs, executable: true },
  { relPath: "shell/webview.gjs", embeddedPath: webviewGjs, executable: true },
  { relPath: "shell/gnome-osd/metadata.json", embeddedPath: osdMetadata },
  { relPath: "shell/gnome-osd/extension.js", embeddedPath: osdExtension },
  { relPath: "shell/gnome-osd/osd.js", embeddedPath: osdJs },
  { relPath: "shell/gnome-osd/stylesheet.css", embeddedPath: osdCss },
  { relPath: "assets/icons/openscribe.svg", embeddedPath: iconLogo },
  { relPath: "assets/icons/openscribe-idle.svg", embeddedPath: iconIdle },
  { relPath: "assets/icons/openscribe-ptt.svg", embeddedPath: iconPtt },
  { relPath: "assets/icons/openscribe-handsfree.svg", embeddedPath: iconHandsfree },
  { relPath: "assets/icons/openscribe-committing.svg", embeddedPath: iconCommitting },
  { relPath: "assets/icons/openscribe-paused.svg", embeddedPath: iconPaused },
  { relPath: "assets/icons/openscribe-error.svg", embeddedPath: iconError },
  { relPath: "scripts/install-input-access.sh", embeddedPath: scriptInstallInput, executable: true },
  { relPath: "scripts/uninstall-input-access.sh", embeddedPath: scriptUninstallInput, executable: true },
  { relPath: "scripts/install-gnome-osd.sh", embeddedPath: scriptInstallOsd, executable: true },
  { relPath: "scripts/uninstall-gnome-osd.sh", embeddedPath: scriptUninstallOsd, executable: true },
]);

void runDaemonCli();
