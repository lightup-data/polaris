// OS notifications for problems a user must not miss. The desktop app's Code tab
// shows neither the status line nor hook messages, so the daemon raises these
// itself. Quiet by design: only state changes notify, never an ongoing condition,
// and each kind/key is rate-limited.

export type Send = (message: string) => void;

export interface NotifyInput {
  now: number;
  serverDownSince: number | null;
  // Live (non-dormant) sessions: drift = age of the oldest queued event
  sessions: Array<{ key: string; driftSec: number | null; queued: number }>;
  // Logins used by live sessions
  logins: Array<{ profile: string; email: string; expiresAt: number | null; local: boolean }>;
}

export const SERVER_DOWN_AFTER_MS = 3 * 60_000;
export const DRIFT_ALERT_SEC = 10 * 60;
export const LOGIN_WARN_MS = 24 * 60 * 60_000;
export const RATE_LIMIT_MS = 60 * 60_000;

const human = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`;
};

export class Notifier {
  private serverAlerted = false;
  private drifting = new Set<string>();
  private loginState = new Map<string, "ok" | "expiring" | "expired">();
  private lastSent = new Map<string, number>();

  constructor(private send: Send, private rateLimitMs = RATE_LIMIT_MS) {}

  private emit(kind: string, key: string, now: number, message: string): void {
    const id = `${kind}:${key}`;
    const last = this.lastSent.get(id);
    if (last !== undefined && now - last < this.rateLimitMs) return;
    this.lastSent.set(id, now);
    this.send(message);
  }

  evaluate(input: NotifyInput): void {
    const { now } = input;

    // (a) server unreachable for a while, and its recovery
    const down = input.serverDownSince !== null && now - input.serverDownSince >= SERVER_DOWN_AFTER_MS;
    if (down && !this.serverAlerted) {
      this.serverAlerted = true;
      this.emit("server-down", "server", now, "Polaris server unreachable — your events are queued and will sync when it's back.");
    } else if (input.serverDownSince === null && this.serverAlerted) {
      this.serverAlerted = false;
      this.emit("server-back", "server", now, "Polaris server is back — queued events are syncing.");
    }

    // (b) a live session's events stuck in the outbox; re-arms once its queue drains
    const seen = new Set<string>();
    for (const s of input.sessions) {
      seen.add(s.key);
      if (s.driftSec === null) { this.drifting.delete(s.key); continue; }
      if (s.driftSec >= DRIFT_ALERT_SEC && !this.drifting.has(s.key)) {
        this.drifting.add(s.key);
        this.emit("drift", s.key, now, `Events from #${s.key} aren't syncing (${s.queued} queued, ${human(s.driftSec * 1000)} behind).`);
      }
    }
    for (const k of [...this.drifting]) if (!seen.has(k)) this.drifting.delete(k);

    // (c) a login in use has expired or is about to (renewal should prevent both)
    for (const l of input.logins) {
      const state = l.expiresAt === null ? "ok" : l.expiresAt <= now ? "expired" : l.expiresAt - now <= LOGIN_WARN_MS ? "expiring" : "ok";
      const prev = this.loginState.get(l.profile) ?? "ok";
      this.loginState.set(l.profile, state);
      if (state === prev || state === "ok") continue;
      const relogin = `polaris login${l.local ? " --local" : ""} --profile ${l.profile}`;
      if (state === "expired") this.emit("login-expired", l.profile, now, `Polaris login for ${l.email} expired — run: ${relogin}`);
      else this.emit("login-expiring", l.profile, now, `Polaris login for ${l.email} expires in ${human(l.expiresAt! - now)} — run: ${relogin}`);
    }
  }
}

// Desktop notification. The message is passed as an argument (AppleScript argv /
// notify-send arg), never spliced into a script, so no quoting can break out.
export function osNotify(message: string): void {
  try {
    if (process.platform === "darwin") {
      Bun.spawn(["osascript", "-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "Polaris"', "-e", "end run", message],
        { stdout: "ignore", stderr: "ignore" });
    } else if (process.platform === "linux" && Bun.which("notify-send")) {
      Bun.spawn(["notify-send", "Polaris", message], { stdout: "ignore", stderr: "ignore" });
    }
  } catch { /* best-effort */ }
}

// Opt-out: POLARIS_NOTIFICATIONS=off, or "notifications": false in config.json
export function notificationsEnabled(config: { notifications?: unknown } | null): boolean {
  if ((process.env.POLARIS_NOTIFICATIONS ?? "").toLowerCase() === "off") return false;
  return config?.notifications !== false;
}
