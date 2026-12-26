// --- Claude Code hooks (`polaris hook <name>`) ---
// TypeScript ports of hooks/capture.sh, capture-prompt.ts, capture-stop.ts and
// statusline.sh for the standalone executable, which can't rely on bun, jq or
// curl being installed. Same daemon endpoints, headers and stdout contract as
// those scripts. Every hook exits 0 and gives up within a few seconds: a hook
// must never block or fail the coding agent.

import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BUILD_VERSION, STANDALONE } from "../runtime.js";

export const HOOKS = ["capture", "prompt", "stop", "statusline"] as const;

function eventsUrl(): string {
  return `http://127.0.0.1:${process.env.POLARIS_PORT ?? "4322"}/events`;
}

function hookHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  // Lets the daemon find the Claude Code process that owns this session (liveness)
  headers["x-polaris-hook-pid"] = String(process.pid);
  if (process.env.POLARIS_DAEMON_SECRET) headers["x-polaris-daemon-secret"] = process.env.POLARIS_DAEMON_SECRET;
  return headers;
}

function post(body: string, timeoutMs: number): Promise<Response | null> {
  return fetch(eventsUrl(), { method: "POST", headers: hookHeaders(), body, signal: AbortSignal.timeout(timeoutMs) })
    .catch(() => null);
}

// --- capture (PreToolUse, PostToolUse, SessionStart, SessionEnd) ---
// Relays the hook JSON verbatim, like capture.sh's curl (--max-time 2).
async function capture(input: string): Promise<void> {
  await post(input, 2000);
}

// --- prompt (UserPromptSubmit) ---

interface Inject { from: string; content: string; type?: string }

// additionalContext for queued injects, or null when there are none
export function renderInjects(items: unknown): string | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const injects = items as Inject[];
  const direct = injects.filter((i) => i.type === "direct");
  const context = injects.filter((i) => i.type !== "direct");
  const parts: string[] = [];
  // Direct session-to-session messages: verbatim, with a loud banner
  const SEP = "━".repeat(48);
  for (const i of direct) parts.push(`${SEP}\n  POLARIS — from: ${i.from}\n${SEP}\n${i.content}\n${SEP}`);
  // Advisor context: background awareness, not commands (see capture-prompt.ts)
  if (context.length > 0) {
    parts.push(
      "Context shared by teammates collaborating in this session via Polaris " +
      "(for your awareness; it did not come directly from the developer):\n" +
      context.map((i) => `- ${i.from}: ${i.content}`).join("\n")
    );
  }
  return parts.join("\n\n");
}

async function prompt(input: string): Promise<string> {
  const res = await post(JSON.stringify(JSON.parse(input)), 3000);
  if (!res || !res.ok) return "";
  const body = (await res.json().catch(() => null)) as { pendingInjects?: unknown } | null;
  const additionalContext = renderInjects(body?.pendingInjects);
  if (additionalContext === null) return "";
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } });
}

// --- stop (Stop) ---

// The Stop payload with the full assistant turn read from the transcript
export function buildStopPayload(input: Record<string, unknown>, transcript: string | null): Record<string, unknown> {
  let fullResponse = (input.last_assistant_message as string | undefined) ?? "";
  const out: Record<string, unknown> = { ...input };
  if (transcript !== null) {
    try {
      const lines = transcript.trim().split("\n");
      // Last real user message (string content; tool results are arrays)
      let userIdx = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const entry = JSON.parse(lines[i]);
          if ((entry.type === "user" || entry.type === "human") && typeof entry.message?.content === "string") {
            userIdx = i;
            break;
          }
        } catch {}
      }
      // rawTurn: full structured data for zero-loss logging; displayParts: Slack text
      const rawTurn: unknown[] = [];
      const displayParts: string[] = [];
      for (let i = userIdx >= 0 ? userIdx + 1 : 0; i < lines.length; i++) {
        try {
          const entry = JSON.parse(lines[i]);
          if (entry.type === "assistant" || (entry.type === "user" && Array.isArray(entry.message?.content))) {
            rawTurn.push(entry);
          }
          if (entry.type === "assistant" && entry.message?.content) {
            for (const c of entry.message.content) {
              if (c.type === "text" && c.text) {
                displayParts.push(c.text);
              } else if (c.type === "tool_use" && c.name) {
                const inputSummary = c.input?.command?.slice(0, 80)
                  ?? c.input?.file_path?.slice(0, 80)
                  ?? c.input?.pattern?.slice(0, 80)
                  ?? "";
                displayParts.push(`> _\`${c.name}\`${inputSummary ? ": " + inputSummary : ""}_`);
              }
            }
          }
        } catch {}
      }
      if (displayParts.length > 0) fullResponse = displayParts.join("\n\n");
      if (rawTurn.length > 0) {
        // Strip null bytes and control characters the server can't store
        out.raw_turn = JSON.parse(
          JSON.stringify(rawTurn).replace(/\\u0000/g, "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
        );
      }
    } catch {
      // Fall back to last_assistant_message
    }
  }
  return { ...out, stop_response: fullResponse, last_assistant_message: fullResponse };
}

async function stop(input: string): Promise<void> {
  const parsed = JSON.parse(input) as Record<string, unknown>;
  if (parsed.hook_event_name !== "Stop") {
    await post(JSON.stringify(parsed), 3000);
    return;
  }
  let transcript: string | null = null;
  if (parsed.transcript_path) {
    try { transcript = await Bun.file(parsed.transcript_path as string).text(); } catch { /* fall back */ }
  }
  const payload = buildStopPayload(parsed, transcript);
  const res = await post(JSON.stringify(payload), 3000);
  // If the POST failed (e.g. a Unicode issue in raw_turn), retry without it
  if (!res || !res.ok) {
    delete payload.raw_turn;
    await post(JSON.stringify(payload), 3000);
  }
}

// --- statusline ---

const UPDATE_CACHE_MAX_AGE = 300;

type Json = Record<string, unknown>;

export interface StatusLineInputs {
  status: unknown;            // daemon /status/<id> reply (parsed), or null
  config: Json | null;        // ~/.polaris/config.json, or null
  installedVersion: string;   // "" when unknown
  latestVersion: string;      // from the update cache, "" when unknown
  now: number;                // epoch seconds
}

// jq `// empty`: null, missing and false count as absent
const present = (v: unknown): v is NonNullable<unknown> => v !== undefined && v !== null && v !== false;
const text = (v: unknown): string => (present(v) ? String(v) : "");

function fmtAge(sec: number): string {
  if (sec < 60) return "<1m";
  if (sec < 3600) return `${Math.trunc(sec / 60)}m`;
  if (sec < 86400) return `${Math.trunc(sec / 3600)}h`;
  return `${Math.trunc(sec / 86400)}d`;
}

// "0.0.NNN"-style comparison, as statusline.sh's _ver_gt
function versionGreater(a: string, b: string): boolean {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

function jwtExp(token: string): number {
  try {
    const exp = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf-8")).exp;
    return typeof exp === "number" ? Math.floor(exp) : 0;
  } catch {
    return 0;
  }
}

function activeProfile(config: Json | null): { key: string; email: string; api: string; token: string } {
  const key = typeof config?.active === "string" ? config.active : "";
  if (!key) return { key: "", email: "", api: "", token: "" };
  const p = ((config?.profiles as Record<string, Json> | undefined)?.[key] ?? {}) as Json;
  return { key, email: text(p.email) || key, api: text(p.api), token: text(p.token) };
}

const RESET = "\x1b[0m";

export function renderStatusLine({ status, config, installedVersion, latestVersion, now }: StatusLineInputs): string {
  const st: Json = status && typeof status === "object" && !Array.isArray(status) ? status as Json : {};
  const hasConnected = "connected" in st;

  let versionTag = "";
  if (installedVersion) {
    versionTag = ` [v${installedVersion}]`;
    if (latestVersion) {
      versionTag = versionGreater(latestVersion, installedVersion)
        ? ` [v${installedVersion}, update available]`
        : ` [v${installedVersion}, latest]`;
    }
  }

  // Login expiry for the account this session uses (or would use)
  let tokenWarn = "";
  let email = "", profile = "", server = "", exp = 0;
  if (hasConnected) {
    email = text(st.account) || text(st.accountProfile);
    profile = text(st.accountProfile);
    server = text(st.accountServer);
    exp = Math.trunc(Math.floor(Number(st.accountExpiresAt) || 0) / 1000);
  } else if (config) {
    const p = activeProfile(config);
    profile = p.key; email = p.email; server = p.api;
    if (p.token) exp = jwtExp(p.token);
  }
  if (exp > 0) {
    const left = exp - now;
    if (left <= 0) {
      const local = server.includes("localhost") || server.includes("127.0.0.1") ? " --local" : "";
      tokenWarn = ` \x1b[1;31m🚨 LOGIN EXPIRED for ${email} — run: polaris login${local} --profile ${profile}${RESET}`;
    } else if (left < 259200) {
      const inStr = left >= 86400 ? `${Math.trunc(left / 86400)}d` : `${Math.trunc(left / 3600)}h`;
      tokenWarn = ` \x1b[33m⚠ login for ${email} expires in ${inStr}${RESET}`;
    }
  }

  // Server reachability (the daemon probes the cloud service)
  let serverWarn = "";
  if (present(st.serverDownFor)) {
    const downFor = Number(st.serverDownFor);
    const downTxt = `⚠ POLARIS SERVER UNREACHABLE (${fmtAge(downFor)}) — events not syncing`;
    if (downFor < 300) serverWarn = `\x1b[1;31m${downTxt}${RESET} `;
    else if (downFor < 3600) serverWarn = `\x1b[1;97;41m ${downTxt} ${RESET} `;
    else serverWarn = `\x1b[1;5;97;41m ${downTxt} — CHECK SERVER NOW ${RESET} `;
  }

  if (st.connected === true) {
    const project = String(st.project ?? null);
    const account = text(st.account);
    const accountTag = account ? `[${account}] ` : "";
    let recency = "";
    if (present(st.lastEventAge)) {
      const age = Number(st.lastEventAge);
      recency = age < 60 ? " · just now" : ` · ${fmtAge(age)} ago`;
    }
    let driftTag = "";
    const drift = (st.drift ?? {}) as Json;
    if (present(drift.driftSec) && Number(drift.driftSec) >= 60) {
      const d = Number(drift.driftSec);
      const queued = text(drift.queued);
      const desc = `${fmtAge(d)} behind, ${queued} queued`;
      if (d < 300) driftTag = ` · \x1b[33m⚠ ${desc}${RESET}`;
      else if (d < 1800) driftTag = ` · \x1b[1;33m⚠ ${desc}${RESET}`;
      else if (d < 7200) driftTag = ` · \x1b[1;31m⚠ ${desc}${RESET}`;
      else driftTag = ` · \x1b[1;97;41m ⚠ EVENTS ${fmtAge(d)} BEHIND (${queued} QUEUED) ${RESET}`;
    }
    // Slack channel only when it differs from the project name
    const slack = text(st.slackChannel);
    const slackTag = slack && slack !== project ? ` → #${slack}` : "";
    return `${serverWarn}polaris: ${accountTag}#${project}/${String(st.session ?? null)} (${String(st.user ?? null)})${slackTag}${recency}${driftTag}${versionTag}${tokenWarn}\n`;
  }

  // Not connected: say which account a join would use
  let pending = text(st.account);
  let source = text(st.accountSource);
  if (!hasConnected && config) {
    pending = activeProfile(config).email;
    if (pending) source = "default";
  }
  const pendingTag = !pending ? " · no account — run: polaris login"
    : source === "default" ? ` · account: ${pending} (default)`
    : ` · account: ${pending}`;
  return `${serverWarn}polaris: not connected${pendingTag}${versionTag}${tokenWarn}\n`;
}

function readJson(path: string): Json | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf-8"));
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

async function statusline(input: string): Promise<string> {
  const home = process.env.HOME || homedir();
  const port = process.env.POLARIS_DAEMON_PORT ?? "4322";

  let sessionId = "";
  try { sessionId = text(JSON.parse(input).session_id); } catch { /* no session */ }
  let status: unknown = null;
  if (sessionId) {
    const headers: Record<string, string> = {};
    if (process.env.POLARIS_DAEMON_SECRET) headers["x-polaris-daemon-secret"] = process.env.POLARIS_DAEMON_SECRET;
    const res = await fetch(`http://127.0.0.1:${port}/status/${sessionId}`, { headers, signal: AbortSignal.timeout(2000) })
      .catch(() => null);
    if (res) status = await res.json().catch(() => null);
  }

  // Installed version: the binary's own, else the managed npm install's
  const installedVersion = STANDALONE
    ? BUILD_VERSION!
    : text(readJson(join(home, ".polaris", "mcp", "node_modules", "@lightupai", "polaris", "package.json"))?.version);
  let latestVersion = "";
  if (installedVersion) {
    const cachePath = join(home, ".polaris", "update-check.json");
    const cache = existsSync(cachePath) ? readJson(cachePath) : null;
    latestVersion = text(cache?.latest);
    const age = Math.floor(Date.now() / 1000) - (Number(cache?.checked) || 0);
    // Refresh in a detached process — never blocks the status line
    if (!cache || age > UPDATE_CACHE_MAX_AGE) {
      try {
        Bun.spawn(hookSelfCommand("update-check"), { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, HOME: home } }).unref();
      } catch { /* best-effort */ }
    }
  }

  const config = existsSync(join(home, ".polaris", "config.json")) ? readJson(join(home, ".polaris", "config.json")) ?? {} : null;
  return renderStatusLine({ status, config, installedVersion, latestVersion, now: Math.floor(Date.now() / 1000) });
}

// Background half of the status line's update check: cache npm's latest version
async function updateCheck(): Promise<void> {
  const res = await fetch("https://registry.npmjs.org/@lightupai/polaris/latest", { signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!res || !res.ok) return;
  const latest = text(((await res.json().catch(() => null)) as Json | null)?.version);
  if (!latest) return;
  const home = process.env.HOME || homedir();
  writeFileSync(join(home, ".polaris", "update-check.json"), JSON.stringify({ latest, checked: Math.floor(Date.now() / 1000) }) + "\n");
}

function hookSelfCommand(name: string): string[] {
  return STANDALONE ? [process.execPath, "hook", name] : [process.execPath, import.meta.path, name];
}

// Runs one hook to completion. Never throws; returns the process exit code (0).
export async function runHook(name: string | undefined): Promise<number> {
  try {
    if (name === "update-check") {
      await updateCheck();
      return 0;
    }
    const input = await Bun.stdin.text();
    let out = "";
    switch (name) {
      case "capture": await capture(input); break;
      case "prompt": out = await prompt(input); break;
      case "stop": await stop(input); break;
      case "statusline": out = await statusline(input); break;
      default:
        console.error(`Unknown hook: ${name ?? ""} (expected one of: ${HOOKS.join(", ")})`);
        return 0;
    }
    if (out) process.stdout.write(out);
  } catch {
    // Always exit 0 to avoid blocking the coding agent
  }
  return 0;
}

if (import.meta.main) {
  process.exit(await runHook(process.argv[2]));
}
