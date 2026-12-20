import { createLineParser, joinPath } from "../core/paths.ts";
import { getAppRoot } from "../core/runtime.ts";
import type { InputBackend, TextInjectionResult, TextInjector } from "./backend.ts";

interface IbusReply {
  id?: number;
  ready?: boolean;
  ok?: boolean;
  focused?: boolean;
  reason?: string;
}

interface PendingRequest {
  resolve: (reply: IbusReply | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Primary Unicode-native TextInjector backed by `shell/ibus.gjs` (dynamic unprivileged
 * `IBus.Engine` over `ibus-daemon`), with automatic transparent fallback to `InputBackend`
 * (`openscribe-inputd` uinput) on non-IBus desktops or non-IME targets.
 */
export class IbusTextInjector implements TextInjector {
  readonly name = "ibus+uinput";
  private readonly fallback: Pick<InputBackend, "typeText">;
  private readonly scriptPathOverride?: string;
  private readonly gjsBinOverride?: string | null;

  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private ready = false;
  private unavailable = false;
  private stopped = false;
  private nextId = 1;
  private sessionSeq = 0;
  private readyWaiters: Array<(ok: boolean) => void> = [];
  private readonly pending = new Map<number, PendingRequest>();
  private activationPromise: Promise<void> = Promise.resolve();

  constructor(options: {
    fallback: Pick<InputBackend, "typeText">;
    scriptPath?: string;
    gjsBin?: string | null;
  }) {
    this.fallback = options.fallback;
    this.scriptPathOverride = options.scriptPath;
    this.gjsBinOverride = options.gjsBin;
  }

  isIbusReady(): boolean {
    return this.ready && this.proc !== null && this.proc.exitCode === null;
  }

  start(): void {
    this.stopped = false;
    this.unavailable = false;
    void this.ensureStarted();
  }

  stop(): void {
    this.stopped = true;
    this.ready = false;
    this.resolveReadyWaiters(false);
    this.flushPending();
    if (this.proc && this.proc.exitCode === null) {
      this.writeLine({ id: 0, cmd: "quit" });
      const p = this.proc;
      setTimeout(() => {
        if (p.exitCode === null) {
          try { p.kill("SIGTERM"); } catch {}
        }
      }, 150);
    }
    this.proc = null;
  }

  onSessionStart(): Promise<void> {
    const seq = ++this.sessionSeq;
    const task = (async () => {
      if (this.stopped || this.unavailable) return;
      const isReady = await this.ensureStarted();
      if (!isReady || this.stopped || seq !== this.sessionSeq) return;
      await this.request({ cmd: "activate" }, 450);
    })();
    this.activationPromise = task;
    return task;
  }

  async onSessionEnd(): Promise<void> {
    const seq = this.sessionSeq;
    await this.activationPromise;
    if (this.stopped || seq !== this.sessionSeq || !this.isIbusReady()) return;
    await this.request({ cmd: "deactivate" }, 450);
  }

  async injectText(text: string, delayMs: number): Promise<TextInjectionResult> {
    if (!text) return { injected: false, method: "empty" };

    await this.activationPromise;
    if (!this.stopped && !this.unavailable) {
      const isReady = await this.ensureStarted();
      if (isReady) {
        const reply = await this.request({ cmd: "commit", text }, 600);
        if (reply?.ok) return { injected: true, method: "ibus" };
      }
    }

    return this.fallback.typeText(text, delayMs);
  }

  private async ensureStarted(): Promise<boolean> {
    if (this.stopped || this.unavailable) return false;
    if (this.isIbusReady()) return true;

    if (!this.proc || this.proc.exitCode !== null) {
      const gjs = this.gjsBinOverride !== undefined ? this.gjsBinOverride : Bun.which("gjs");
      const script = this.scriptPathOverride ?? joinPath(getAppRoot(), "shell", "ibus.gjs");
      if (!gjs || !(await Bun.file(script).exists())) {
        this.unavailable = true;
        return false;
      }

      let proc: ReturnType<typeof Bun.spawn>;
      try {
        proc = Bun.spawn([gjs, "-m", script], {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "ignore",
          onExit: () => {
            if (this.proc === proc) {
              this.proc = null;
              this.ready = false;
              this.resolveReadyWaiters(false);
              this.flushPending();
            }
          },
        });
      } catch {
        this.unavailable = true;
        return false;
      }
      this.proc = proc;
      this.readStdout(proc);
    }

    return new Promise<boolean>((resolve) => {
      if (this.isIbusReady()) return resolve(true);
      if (this.unavailable || !this.proc || this.proc.exitCode !== null) return resolve(false);
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), 600);
      this.readyWaiters.push(done);
    });
  }

  private readStdout(proc: ReturnType<typeof Bun.spawn>): void {
    const stdout = proc.stdout;
    if (!stdout || typeof stdout === "number") return;

    const parser = createLineParser((line) => {
      try {
        const msg = JSON.parse(line) as IbusReply;
        if (typeof msg.ready === "boolean") {
          this.ready = msg.ready;
          if (!msg.ready) this.unavailable = true;
          this.resolveReadyWaiters(msg.ready);
          return;
        }
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.resolve(msg);
          }
        }
      } catch {}
    });

    void (async () => {
      const reader = stdout.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) parser.push(value);
        }
      } catch {}
    })();
  }

  private writeLine(obj: Record<string, unknown>): boolean {
    if (!this.proc || this.proc.exitCode !== null) return false;
    try {
      (this.proc.stdin as { write(data: string): void } | undefined)?.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  private request(payload: Record<string, unknown>, timeoutMs: number): Promise<IbusReply | null> {
    if (!this.isIbusReady()) return Promise.resolve(null);
    const id = this.nextId++;
    return new Promise<IbusReply | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      if (!this.writeLine({ id, ...payload })) {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  private resolveReadyWaiters(ok: boolean): void {
    for (const fn of this.readyWaiters.splice(0)) fn(ok);
  }

  private flushPending(): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    this.pending.clear();
  }
}
