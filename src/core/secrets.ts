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
  get: (service, name) => bunSecrets.get({ service, name }).then((v) => v ?? null),
  set: (service, name, value) => bunSecrets.set({ service, name, value }),
  delete: (service, name) => bunSecrets.delete({ service, name }),
};

export function maskSecret(value: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.length <= 8 ? "********" : `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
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

  /** Resolution order: ELEVENLABS_API_KEY env -> OS keyring (libsecret) -> 0600 dotfile. */
  async getApiKey(checkKeyringWhenEnv = false): Promise<{ key: string | null; source: SecretSource; keyringAvailable: boolean }> {
    const envVal = this.env[ENV_VAR]?.trim();
    if (envVal) {
      const keyringAvailable = checkKeyringWhenEnv
        ? await this.keyring.get(SERVICE_ID, SECRET_NAME).then(() => true, () => false)
        : true;
      return { key: envVal, source: "env", keyringAvailable };
    }

    let keyringAvailable = true;
    try {
      const stored = (await this.keyring.get(SERVICE_ID, SECRET_NAME))?.trim();
      if (stored) return { key: stored, source: "keyring", keyringAvailable: true };
    } catch {
      keyringAvailable = false;
    }

    const fileVal = await this.readDotfile();
    return { key: fileVal, source: fileVal ? "dotfile" : "none", keyringAvailable };
  }

  async getStatus(): Promise<SecretStatus> {
    const { key, source, keyringAvailable } = await this.getApiKey(true);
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
      await Bun.file(this.dotfilePath).delete().catch(() => {});
    } catch {
      await writePrivateFile(this.dotfilePath, JSON.stringify({ [SECRET_NAME]: value }, null, 2) + "\n");
    }
    return this.getStatus();
  }

  async clearApiKey(): Promise<SecretStatus> {
    await this.keyring.delete(SERVICE_ID, SECRET_NAME).catch(() => {});
    await Bun.file(this.dotfilePath).delete().catch(() => {});
    return this.getStatus();
  }

  private async readDotfile(): Promise<string | null> {
    try {
      const data = (await Bun.file(this.dotfilePath).json()) as Record<string, unknown>;
      return typeof data[SECRET_NAME] === "string" && data[SECRET_NAME].trim()
        ? data[SECRET_NAME].trim()
        : null;
    } catch {
      return null;
    }
  }
}
