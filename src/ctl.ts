#!/usr/bin/env bun
import { getRuntimeInfoPath, type RuntimeInfo } from "./api/server.ts";

const USAGE = `openscribe-ctl — Modular control CLI for OpenScribe daemon

Usage:
  openscribe ctl status
  openscribe ctl devices
  openscribe ctl ptt-start | ptt-end
  openscribe ctl handsfree-start | handsfree-stop | handsfree-toggle
  openscribe ctl stop | cancel
  openscribe ctl pause | resume | toggle-pause
  openscribe ctl open-ui | quit
`;

async function loadRuntime(): Promise<RuntimeInfo> {
  const path = getRuntimeInfoPath();
  try {
    return (await Bun.file(path).json()) as RuntimeInfo;
  } catch {
    console.error(`OpenScribe daemon is not running (missing ${path}). Start it with: openscribe`);
    process.exit(1);
  }
}

export async function runCtl(args: string[]): Promise<void> {
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(USAGE);
    return;
  }

  const rt = await loadRuntime();
  const base = `http://127.0.0.1:${rt.port}`;
  const headers = { "X-OpenScribe-Token": rt.token };

  if (cmd === "status") {
    const resp = await fetch(`${base}/api/v1/state`, { headers });
    console.log(JSON.stringify(await resp.json(), null, 2));
    return;
  }

  if (cmd === "devices") {
    const resp = await fetch(`${base}/api/v1/devices`, { headers });
    console.log(JSON.stringify(await resp.json(), null, 2));
    return;
  }

  const resp = await fetch(`${base}/api/v1/action/${encodeURIComponent(cmd)}`, {
    method: "POST",
    headers,
  });
  const text = await resp.text();
  if (!resp.ok) {
    console.error(`Error (${resp.status}): ${text}`);
    process.exit(1);
  }
  console.log(text);
}

if (import.meta.main) {
  void runCtl(Bun.argv.slice(2));
}
