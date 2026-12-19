import { secrets as bunSecrets } from "bun";
import { getConfigDir } from "./config.ts";
import { joinPath, writePrivateFile } from "./paths.ts";
import type { SecretSource, SecretStatus } from "./types.ts";

const SERVICE_ID = "dev.openscribe.app";
const SECRET_NAME = "elevenlabs-api-key";
const ENV_VAR = "ELEVENLABS_API_KEY";

export interface KeyringDriver {
  get(service: string, name: string): Promise<string | null>;
  set(service: string, name: string, value: string): Promise<void>;
  delete(service: string, name: string): Promise<boolean>;
}

const defaultKeyringDriver: KeyringDriver = {
  async get(service, name) {
    return (await bunSecrets.get({ service, name })) ?? null;
  },
  async set(service, name, value) {
    await bunSecrets.set({ service, name, value });
  },
  async delete(service, name) {
    return await bunSecrets.delete({ service, name });
  },
};

export function maskSecret(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length <= 8) return "********";
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export class SecretStore {
  private readonly dotfilePath: string;
  private readonly keyring: KeyringDriver;
  private readonly env: Record<string, string | undefined>;

  constructor(options?: {
    dotfilePath?: string;
    keyring?: KeyringDriver;
    env?: Record<string, string | undefined>;
  }) {
    this.dotfilePath = options?.dotfilePath ?? joinPath(getConfigDir(), "secrets.json");
    this.keyring = options?.keyring ?? defaultKeyringDriver;
    this.env = options?.env ?? Bun.env;
  }

  /**
   * Resolution order:
   * 1. ELEVENLABS_API_KEY environment variable (highest precedence, read-only override)
   * 2. OS Secret Service / libsecret via Bun.secrets (GNOME Keyring / KWallet / KeePassXC)
   * 3. 0600 dotfile (~/.config/openscribe/secrets.json) fallback
   */
  async getApiKey(): Promise<{ key: string | null; source: SecretSource; keyringAvailable: boolean }> {
    const envVal = this.env[ENV_VAR]?.trim();
    if (envVal) {
      const keyringAvailable = await this.probeKeyring();
      return { key: envVal, source: "env", keyringAvailable };
    }

    let keyringAvailable = true;
    try {
      const stored = await this.keyring.get(SERVICE_ID, SECRET_NAME);
      if (stored?.trim()) {
        return { key: stored.trim(), source: "keyring", keyringAvailable: true };
      }
    } catch {
      keyringAvailable = false;
    }

    const fileVal = await this.readDotfile();
    if (fileVal) {
      return { key: fileVal, source: "dotfile", keyringAvailable };
    }

    return { key: null, source: "none", keyringAvailable };
  }

  async getStatus(): Promise<SecretStatus> {
    const { key, source, keyringAvailable } = await this.getApiKey();
    return {
      configured: Boolean(key),
      source,
      masked: maskSecret(key),
      keyringAvailable,
      ...(source === "dotfile" && !keyringAvailable
        ? { warning: "OS keyring unavailable; API key stored in 0600 local file." }
        : {}),
    };
  }

  async setApiKey(rawKey: string): Promise<SecretStatus> {
    const value = rawKey.trim();
    if (!value) throw new Error("API key cannot be empty");

    try {
      await this.keyring.set(SERVICE_ID, SECRET_NAME, value);
      // Clean up any stale dotfile copy if keyring succeeded.
      await this.deleteDotfile();
      return this.getStatus();
    } catch {
      await this.writeDotfile(value);
      return this.getStatus();
    }
  }

  async clearApiKey(): Promise<SecretStatus> {
    try {
      await this.keyring.delete(SERVICE_ID, SECRET_NAME);
    } catch {
      // Ignore if keyring unavailable
    }
    await this.deleteDotfile();
    return this.getStatus();
  }

  private async probeKeyring(): Promise<boolean> {
    try {
      await this.keyring.get(SERVICE_ID, SECRET_NAME);
      return true;
    } catch {
      return false;
    }
  }

  private async readDotfile(): Promise<string | null> {
    try {
      const text = await Bun.file(this.dotfilePath).text();
      const data = JSON.parse(text) as Record<string, unknown>;
      return typeof data[SECRET_NAME] === "string" && data[SECRET_NAME].trim()
        ? data[SECRET_NAME].trim()
        : null;
    } catch {
      return null;
    }
  }

  private async writeDotfile(value: string): Promise<void> {
    const payload = JSON.stringify({ [SECRET_NAME]: value }, null, 2) + "\n";
    await writePrivateFile(this.dotfilePath, payload);
  }

  private async deleteDotfile(): Promise<void> {
    try {
      await Bun.file(this.dotfilePath).delete();
    } catch {
      // File did not exist
    }
  }
}
