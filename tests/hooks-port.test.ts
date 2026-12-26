import { describe, expect, test, afterAll } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderInjects, buildStopPayload } from "../src/hooks/hooks";

// The TypeScript hooks (`polaris hook <name>`, used by the standalone binary)
// must behave exactly like the shell/bun hooks they replace: same output for the
// same daemon reply, same request to the daemon for the same input.

const ROOT = join(import.meta.dir, "..");
const HOOKS_TS = join(ROOT, "src", "hooks", "hooks.ts");

let reply: unknown = {};
const requests: { path: string; headers: Headers; body: string }[] = [];
const stub = Bun.serve({
  port: 0,
  async fetch(req) {
    requests.push({ path: new URL(req.url).pathname, headers: req.headers, body: await req.text() });
    return Response.json(reply);
  },
});
afterAll(() => stub.stop(true));

async function run(cmd: string[], stdin: string, env: Record<string, string>): Promise<string> {
  const proc = Bun.spawn(cmd, {
    stdin: new TextEncoder().encode(stdin),
    env: { ...process.env, POLARIS_DAEMON_SECRET: "", ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return out;
}

// --- status line ---

interface Scenario {
  name: string;
  reply?: unknown;
  port?: number;               // 9 = daemon down
  config?: unknown;
  installed?: string;          // ~/.polaris/mcp package version
  latest?: string;             // fresh update-check cache
  stdin?: string;
}

const H = 3600_000;
const now = Date.now();
const jwt = (expMs: number) => `x.${Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000) })).toString("base64url")}.y`;
const connected = { connected: true, project: "pj", session: "s1", user: "user:m" };
const workConfig = { active: "w", profiles: { w: { email: "me@work.com", api: "https://api.example.com", token: jwt(now + 5.5 * H) } } };

const SCENARIOS: Scenario[] = [
  { name: "connected, minimal", reply: connected },
  { name: "connected, account + slack differs + just now", reply: { ...connected, account: "me@work.com", slackChannel: "pj-slack", lastEventAge: 5 } },
  { name: "connected, slack same as project, 3h ago", reply: { ...connected, slackChannel: "pj", lastEventAge: 3 * 3600 + 5 } },
  { name: "connected, drift 2m", reply: { ...connected, lastEventAge: 120, drift: { driftSec: 120, queued: 3 } } },
  { name: "connected, drift 10m", reply: { ...connected, drift: { driftSec: 600, queued: 7 } } },
  { name: "connected, drift 1h", reply: { ...connected, drift: { driftSec: 3600, queued: 9 } } },
  { name: "connected, drift 3h", reply: { ...connected, drift: { driftSec: 3 * 3600, queued: 12 } } },
  { name: "connected, drift under a minute", reply: { ...connected, drift: { driftSec: 30, queued: 1 } } },
  { name: "server down 30s", reply: { ...connected, serverDownFor: 30 } },
  { name: "server down 20m", reply: { connected: false, serverDownFor: 1200 } },
  { name: "server down 2d", reply: { connected: false, serverDownFor: 2 * 86400 } },
  { name: "not connected, chosen account", reply: { connected: false, account: "me@home.com", accountSource: "selected" } },
  { name: "not connected, default account", reply: { connected: false, account: "me@work.com", accountSource: "default" } },
  { name: "not connected, no account", reply: { connected: false, account: null, accountSource: null } },
  { name: "expired, localhost", reply: { connected: false, account: "me@dev.com", accountSource: "default", accountProfile: "dev", accountServer: "http://localhost:4321", accountExpiresAt: now - H } },
  { name: "expires in 2d", reply: { ...connected, account: "me@work.com", accountProfile: "work", accountServer: "https://api.example.com", accountExpiresAt: now + 2.5 * 24 * H } },
  { name: "plenty of time", reply: { ...connected, account: "me@work.com", accountExpiresAt: now + 10 * 24 * H } },
  { name: "profile without email", reply: { connected: false, accountProfile: "p1", accountExpiresAt: now + 2 * H } },
  { name: "daemon down, no config", port: 9 },
  { name: "daemon down, config with token", port: 9, config: workConfig },
  { name: "daemon down, expired token in config", port: 9, config: { active: "w", profiles: { w: { email: "me@work.com", api: "http://127.0.0.1:4321", token: jwt(now - H) } } } },
  { name: "daemon reply without connected key → config", reply: { error: "nope" }, config: workConfig },
  { name: "no session id", stdin: "{}", config: workConfig },
  { name: "installed version, cache says latest", reply: connected, installed: "0.0.170", latest: "0.0.170" },
  { name: "installed version, update available", reply: { connected: false }, installed: "0.0.170", latest: "0.0.171" },
  { name: "installed version, cache newer major", reply: connected, installed: "0.0.170", latest: "1.0.0" },
];

async function statusLine(cmd: string[], s: Scenario): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "polaris-hooks-port-"));
  try {
    await mkdir(join(home, ".polaris"), { recursive: true });
    if (s.config) await writeFile(join(home, ".polaris", "config.json"), JSON.stringify(s.config));
    if (s.installed) {
      const pkgDir = join(home, ".polaris", "mcp", "node_modules", "@lightupai", "polaris");
      await mkdir(pkgDir, { recursive: true });
      await writeFile(join(pkgDir, "package.json"), JSON.stringify({ version: s.installed }));
      await writeFile(join(home, ".polaris", "update-check.json"), JSON.stringify({ latest: s.latest, checked: Math.floor(Date.now() / 1000) }));
    }
    reply = s.reply ?? {};
    return await run(cmd, s.stdin ?? JSON.stringify({ session_id: "s1" }), {
      HOME: home, POLARIS_DAEMON_PORT: String(s.port ?? stub.port),
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

describe("hook statusline matches hooks/statusline.sh", () => {
  for (const s of SCENARIOS) {
    test(s.name, async () => {
      const shell = await statusLine(["sh", join(ROOT, "hooks", "statusline.sh")], s);
      const port = await statusLine([process.execPath, HOOKS_TS, "statusline"], s);
      expect(shell.length).toBeGreaterThan(0);
      expect(port).toBe(shell);
    });
  }
});

// --- capture ---

describe("hook capture matches hooks/capture.sh", () => {
  test("relays the hook JSON verbatim with the secret and hook-pid headers", async () => {
    const input = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } });
    const sent = [];
    for (const cmd of [["sh", join(ROOT, "hooks", "capture.sh")], [process.execPath, HOOKS_TS, "capture"]]) {
      requests.length = 0;
      expect(await run(cmd, input, { POLARIS_PORT: String(stub.port), POLARIS_DAEMON_SECRET: "sek" })).toBe("");
      expect(requests).toHaveLength(1);
      sent.push(requests[0]);
    }
    for (const r of sent) {
      expect(r.path).toBe("/events");
      expect(r.body).toBe(input);
      expect(r.headers.get("content-type")).toBe("application/json");
      expect(r.headers.get("x-polaris-daemon-secret")).toBe("sek");
      expect(Number(r.headers.get("x-polaris-hook-pid"))).toBeGreaterThan(0);
    }
  });
});

// --- prompt ---

describe("hook prompt matches hooks/capture-prompt.ts", () => {
  const cases: [string, unknown][] = [
    ["no injects", { ok: true }],
    ["empty list", { pendingInjects: [] }],
    ["direct + context", { pendingInjects: [
      { type: "direct", from: "alice", content: "please look at foo.ts" },
      { type: "advisor", from: "bob", content: "the API changed" },
      { from: "carol", content: "fyi: deploy at 5" },
    ] }],
    ["direct only", { pendingInjects: [{ type: "direct", from: "alice", content: "hi\nthere" }] }],
  ];
  for (const [name, body] of cases) {
    test(name, async () => {
      reply = body;
      const input = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "hello" });
      const env = { POLARIS_PORT: String(stub.port), POLARIS_DAEMON_SECRET: "sek" };
      requests.length = 0;
      const orig = await run([process.execPath, join(ROOT, "hooks", "capture-prompt.ts")], input, env);
      const port = await run([process.execPath, HOOKS_TS, "prompt"], input, env);
      expect(port).toBe(orig);
      expect(requests.map((r) => r.body)).toEqual([input, input]);
      expect(requests.every((r) => r.headers.get("x-polaris-daemon-secret") === "sek" && r.headers.get("x-polaris-hook-pid"))).toBe(true);
    });
  }

  test("daemon down → no output", async () => {
    const input = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1" });
    expect(await run([process.execPath, HOOKS_TS, "prompt"], input, { POLARIS_PORT: "9" })).toBe("");
  });

  test("renderInjects formats like capture-prompt.ts", () => {
    expect(renderInjects([])).toBeNull();
    expect(renderInjects(undefined)).toBeNull();
    const SEP = "━".repeat(48);
    expect(renderInjects([{ type: "direct", from: "a", content: "x" }])).toBe(`${SEP}\n  POLARIS — from: a\n${SEP}\nx\n${SEP}`);
  });
});

// --- stop ---

describe("hook stop matches hooks/capture-stop.ts", () => {
  const lines = [
    { type: "user", message: { content: "old prompt" } },
    { type: "assistant", message: { content: [{ type: "text", text: "old answer" }] } },
    { type: "user", message: { content: "do the thing" } },
    { type: "assistant", message: { content: [{ type: "text", text: "On it." }, { type: "tool_use", name: "Bash", input: { command: "ls -la" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", content: "a\u0001b" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/x/y.ts" } }, { type: "text", text: "Done." }] } },
  ];

  async function compare(input: Record<string, unknown>, transcript?: string) {
    const dir = await mkdtemp(join(tmpdir(), "polaris-stop-"));
    try {
      if (transcript !== undefined) {
        await writeFile(join(dir, "t.jsonl"), transcript);
        input = { ...input, transcript_path: join(dir, "t.jsonl") };
      }
      reply = { ok: true };
      const env = { POLARIS_PORT: String(stub.port) };
      requests.length = 0;
      await run([process.execPath, join(ROOT, "hooks", "capture-stop.ts")], JSON.stringify(input), env);
      const orig = requests.map((r) => r.body);
      requests.length = 0;
      await run([process.execPath, HOOKS_TS, "stop"], JSON.stringify(input), env);
      expect(requests.map((r) => r.body)).toEqual(orig);
      return orig;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  test("Stop: full turn from the transcript, raw_turn attached", async () => {
    const [body] = await compare(
      { hook_event_name: "Stop", session_id: "s1", last_assistant_message: "Done." },
      lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );
    const sent = JSON.parse(body);
    expect(sent.stop_response).toBe("On it.\n\n> _`Bash`: ls -la_\n\n> _`Read`: /x/y.ts_\n\nDone.");
    expect(sent.raw_turn).toHaveLength(3);
  });

  test("Stop without a transcript falls back to last_assistant_message", async () => {
    await compare({ hook_event_name: "Stop", session_id: "s1", last_assistant_message: "hi" });
  });

  test("non-Stop events are forwarded as-is", async () => {
    await compare({ hook_event_name: "SubagentStop", session_id: "s1" });
  });

  test("buildStopPayload with an unreadable transcript", () => {
    expect(buildStopPayload({ last_assistant_message: "x" }, null)).toEqual({ last_assistant_message: "x", stop_response: "x" });
  });
});
