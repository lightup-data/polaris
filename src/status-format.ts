// Text for /polaris status: everything the status line shows, for surfaces that don't
// render a status line (e.g. the desktop app's Code tab).

export interface DaemonSessionStatus {
  connected: boolean;
  project?: string;
  session?: string;
  user?: string;
  slackChannel?: string | null;
  account?: string | null;
  accountSource?: "selected" | "default" | null;
  accountProfile?: string | null;
  accountServer?: string | null;
  accountExpiresAt?: number | null;
  lastEventAge?: number | null;
  drift?: { driftSec: number; queued: number } | null;
  serverDownFor?: number | null;
}

function age(sec: number): string {
  if (sec < 60) return "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

function loginLine(s: DaemonSessionStatus, now: number): string | null {
  if (!s.accountExpiresAt) return null;
  const left = s.accountExpiresAt - now;
  if (left <= 0) {
    const local = /localhost|127\.0\.0\.1/.test(s.accountServer ?? "") ? " --local" : "";
    const profile = s.accountProfile ? ` --profile ${s.accountProfile}` : "";
    return `Login: EXPIRED — run: polaris login${local}${profile}`;
  }
  return `Login: valid, expires in ${age(Math.floor(left / 1000))}`;
}

function serverLine(s: DaemonSessionStatus): string {
  return s.serverDownFor != null
    ? `Server: UNREACHABLE for ${age(s.serverDownFor) === "just now" ? "<1m" : age(s.serverDownFor)} — events queued`
    : "Server: reachable";
}

export function formatStatus(s: DaemonSessionStatus, now = Date.now()): string {
  const lines: string[] = [];
  if (s.connected) {
    const account = s.account ? ` — account: ${s.account}` : "";
    const slack = s.slackChannel && s.slackChannel !== s.project ? ` (Slack #${s.slackChannel})` : "";
    lines.push(`Connected: #${s.project}/${s.session} as ${s.user}${account}${slack}`);
    lines.push(`Last event: ${s.lastEventAge == null ? "none yet" : s.lastEventAge < 60 ? "just now" : `${age(s.lastEventAge)} ago`}`);
    lines.push(s.drift && s.drift.queued > 0 ? `Sync: ${s.drift.queued} queued, ${age(s.drift.driftSec)} behind` : "Sync: in sync");
  } else if (s.account) {
    const source = s.accountSource === "selected" ? "chosen for this session" : "default";
    lines.push(`Not connected — would join with account: ${s.account} (${source})`);
  } else {
    lines.push("Not connected — no account — run: polaris login");
  }
  lines.push(serverLine(s));
  const login = loginLine(s, now);
  if (login) lines.push(login);
  return lines.join("\n");
}
