import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { joinPath } from "../src/core/paths.ts";
import { SecretStore, type KeyringDriver } from "../src/core/secrets.ts";

describe("SecretStore (ENV -> OS Keyring -> 0600 dotfile)", () => {
  test("respects ENV > Keyring > Dotfile precedence", async () => {
    const mem = new Map<string, string>();
    const mockKeyring: KeyringDriver = {
      async get(s, n) { return mem.get(`${s}:${n}`) ?? null; },
      async set(s, n, v) { mem.set(`${s}:${n}`, v); },
      async delete(s, n) { return mem.delete(`${s}:${n}`); },
    };
    const tmpDir = `/tmp/openscribe-sec-${Date.now()}`;
    const tmpFile = joinPath(tmpDir, "secrets.json");

    try {
      const envStore = new SecretStore({
        dotfilePath: tmpFile,
        keyring: mockKeyring,
        env: { ELEVENLABS_API_KEY: "env_key_9999" },
      });
      await envStore.setApiKey("keyring_key_1234");
      const envRes = await envStore.getApiKey();
      expect(envRes.source).toBe("env");
      expect(envRes.key).toBe("env_key_9999");

      const keyringStore = new SecretStore({
        dotfilePath: tmpFile,
        keyring: mockKeyring,
        env: {},
      });
      const krRes = await keyringStore.getApiKey();
      expect(krRes.source).toBe("keyring");
      expect(krRes.key).toBe("keyring_key_1234");
    } finally {
      await $`rm -rf ${tmpDir}`.nothrow().quiet();
    }
  });

  test("falls back to 0600 dotfile when OS keyring is unavailable", async () => {
    const failingKeyring: KeyringDriver = {
      async get() { throw new Error("No secret service"); },
      async set() { throw new Error("No secret service"); },
      async delete() { throw new Error("No secret service"); },
    };
    const tmpDir = `/tmp/openscribe-fb-${Date.now()}`;
    const tmpFile = joinPath(tmpDir, "secrets.json");

    try {
      const store = new SecretStore({ dotfilePath: tmpFile, keyring: failingKeyring, env: {} });
      const status = await store.setApiKey("sk_fallback_5678");
      expect(status.configured).toBe(true);
      expect(status.source).toBe("dotfile");
      expect(status.masked).toBe("sk_f...5678");
      expect(status.warning).toBeTruthy();

      const fileStat = await Bun.file(tmpFile).stat();
      expect(fileStat.mode & 0o777).toBe(0o600);
      const dirStat = await Bun.file(tmpDir).stat();
      expect(dirStat.mode & 0o777).toBe(0o700);
    } finally {
      await $`rm -rf ${tmpDir}`.nothrow().quiet();
    }
  });

  test("live OS keyring (Bun.secrets -> libsecret) probe succeeds without error", async () => {
    const liveStore = new SecretStore({ env: {} });
    const status = await liveStore.getStatus();
    if (Bun.env.DBUS_SESSION_BUS_ADDRESS) {
      expect(status.keyringAvailable).toBe(true);
    } else {
      expect(typeof status.keyringAvailable).toBe("boolean");
    }
  });
});
