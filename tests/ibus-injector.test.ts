import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { IbusTextInjector } from "../src/input/ibus-injector.ts";

describe("IbusTextInjector (dynamic IBus -> uinput fallback)", () => {
  test("falls back transparently to uinput when gjs/IBus is unavailable", async () => {
    const fallbackCalls: string[] = [];
    const injector = new IbusTextInjector({
      gjsBin: null,
      fallback: {
        async typeText(text) {
          fallbackCalls.push(text);
          return { injected: true, method: "uinput" };
        },
      },
    });

    injector.start();
    await injector.onSessionStart();
    const res = await injector.injectText("Hello world", 2);
    await injector.onSessionEnd();
    injector.stop();

    expect(res).toEqual({ injected: true, method: "uinput" });
    expect(fallbackCalls).toEqual(["Hello world"]);
  });

  test("commits UTF-8 via helper when focused and falls back to uinput on no_focus", async () => {
    const stamp = Date.now();
    const mockBin = `/tmp/openscribe-mock-gjs-${stamp}.sh`;
    const mockScript = `/tmp/openscribe-mock-ibus-${stamp}.ts`;
    const fallbackCalls: string[] = [];

    await Bun.write(mockBin, `#!/usr/bin/env bash\nexec "${process.execPath}" "$2"\n`, {
      mode: 0o755,
    });
    await $`chmod 755 ${mockBin}`.quiet();
    await Bun.write(
      mockScript,
      `
      console.log(JSON.stringify({ ready: true }));
      const decoder = new TextDecoder();
      let buf = "";
      for await (const chunk of Bun.stdin.stream()) {
        buf += decoder.decode(chunk);
        let nl;
        while ((nl = buf.indexOf("\\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.cmd === "quit") process.exit(0);
          if (msg.cmd === "activate") console.log(JSON.stringify({ id: msg.id, ok: true, focused: true }));
          else if (msg.cmd === "deactivate") console.log(JSON.stringify({ id: msg.id, ok: true }));
          else if (msg.cmd === "commit") {
            if (msg.text.includes("NO_FOCUS")) {
              console.log(JSON.stringify({ id: msg.id, ok: false, reason: "no_focus" }));
            } else {
              console.log(JSON.stringify({ id: msg.id, ok: true }));
            }
          }
        }
      }
      `,
    );

    const injector = new IbusTextInjector({
      gjsBin: mockBin,
      scriptPath: mockScript,
      fallback: {
        async typeText(text) {
          fallbackCalls.push(text);
          return { injected: true, method: "uinput" };
        },
      },
    });

    try {
      injector.start();
      await injector.onSessionStart();
      expect(injector.isIbusReady()).toBe(true);

      const okRes = await injector.injectText("Legend: 我叫传奇。多语言的转换 🚀", 2);
      expect(okRes).toEqual({ injected: true, method: "ibus" });
      expect(fallbackCalls).toEqual([]);

      const fbRes = await injector.injectText("NO_FOCUS fallback ascii", 2);
      expect(fbRes).toEqual({ injected: true, method: "uinput" });
      expect(fallbackCalls).toEqual(["NO_FOCUS fallback ascii"]);

      await injector.onSessionEnd();
    } finally {
      injector.stop();
      await Bun.sleep(40);
      await Bun.file(mockBin).delete().catch(() => {});
      await Bun.file(mockScript).delete().catch(() => {});
    }
  });

  test("live shell/ibus.gjs helper starts, activates, and exits cleanly when ibus-daemon is available", async () => {
    if (!Bun.env.DBUS_SESSION_BUS_ADDRESS || !Bun.which("gjs") || !Bun.which("ibus-daemon")) return;

    const injector = new IbusTextInjector({
      fallback: {
        async typeText() {
          return { injected: true, method: "uinput" };
        },
      },
    });

    try {
      injector.start();
      await injector.onSessionStart();
      expect(injector.isIbusReady()).toBe(true);
      await injector.onSessionEnd();
    } finally {
      injector.stop();
      await Bun.sleep(80);
    }
  });
});
