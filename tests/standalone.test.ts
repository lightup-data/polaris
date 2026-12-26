import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Smoke test of the standalone executable (scripts/build-standalone.sh): builds
// it for this machine — or reuses POLARIS_STANDALONE_BIN — and drives each
// subcommand against a stub daemon, with nothing but the binary on PATH.

const ROOT = join(import.meta.dir, "..");
const version = (JSON.parse(await readFile(join(ROOT, "package.json"), "utf-8")) as { version: string }).version;

let dir = "";
let bin = process.env.POLARIS_STANDALONE_BIN ?? "";

let reply: unknown = {};
const requests: { path: string; headers: Headers; body: string }[] = [];
const stub = Bun.serve({
  port: 0,
  async fetch(req) {
    requests.push({ path: new URL(req.url).pathname, headers: req.headers, body: await req.text() });
    return Response.json(reply);
  },
});

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "polaris-standalone-"));
  if (bin && existsSync(bin)) { bin = realpathSync(bin); return; }
  bin = join(dir, "polaris");
  const build = Bun.spawnSync([
    process.execPath, "build", "--compile", "--define", `__POLARIS_VERSION__="${version}"`,
    join(ROOT, "src", "standalone.ts"), "--outfile", bin,
  ], { stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  bin = realpathSync(bin); // what the binary sees as its own path (macOS: /var → /private/var)
}, 120_000);

afterAll(async () => {
  stub.stop(true);
  await rm(dir, { recursive: true, force: true });
});

// A clean environment: no bun/node/jq on PATH, throwaway HOME
function env(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: "/usr/bin:/bin", HOME: dir, POLARIS_HOME: join(dir, ".polaris"), ...extra };
}

async function run(args: string[], stdin = "", extra: Record<string, string> = {}) {
  const started = Date.now();
  const proc = Bun.spawn([bin, ...args], {
    stdin: new TextEncoder().encode(stdin), env: env(extra), stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code, ms: Date.now() - started };
}

describe("standalone binary", () => {
  // First launch of a freshly built binary is slow on macOS (it scans new executables)
  test("version is embedded at build time", async () => {
    const r = await run(["version"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(version);
  }, 30_000);

  test("help, and bare `polaris` = help", async () => {
    for (const args of [["help"], []]) {
      const r = await run(args);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("Polaris CLI");
      expect(r.stdout).toContain("polaris install");
    }
  });

  test("hook capture posts to the daemon with the secret and hook-pid headers", async () => {
    requests.length = 0;
    const input = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1" });
    const r = await run(["hook", "capture"], input, { POLARIS_PORT: String(stub.port), POLARIS_DAEMON_SECRET: "sek" });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(requests).toHaveLength(1);
    expect(requests[0].path).toBe("/events");
    expect(requests[0].body).toBe(input);
    expect(requests[0].headers.get("x-polaris-daemon-secret")).toBe("sek");
    expect(Number(requests[0].headers.get("x-polaris-hook-pid"))).toBeGreaterThan(0);
  });

  test("hook capture exits 0, fast, when the daemon is down", async () => {
    const r = await run(["hook", "capture"], "{}", { POLARIS_PORT: "9" });
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(2500);
  });

  test("hook prompt returns queued injects as additionalContext", async () => {
    reply = { pendingInjects: [{ type: "advisor", from: "bob", content: "the API changed" }] };
    const r = await run(["hook", "prompt"], JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1" }), { POLARIS_PORT: String(stub.port) });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput.additionalContext).toContain("- bob: the API changed");
  });

  test("hook statusline renders the session's state and the binary's version", async () => {
    reply = { connected: true, project: "pj", session: "s1", user: "user:m", account: "me@work.com", lastEventAge: 3 };
    const r = await run(["hook", "statusline"], JSON.stringify({ session_id: "s1" }), { POLARIS_DAEMON_PORT: String(stub.port) });
    expect(r.code).toBe(0);
    expect(r.stdout.replace(/\x1b\[[0-9;]*m/g, "")).toStartWith(`polaris: [me@work.com] #pj/s1 (user:m) · just now [v${version}`);
  });

  test("install wires Claude Code and the daemon service to the binary itself", async () => {
    // Sandbox: throwaway HOME, and shims for every system command install runs
    // (service managers, lsof, claude, npm) so nothing real is touched.
    const home = join(dir, "install-home");
    const shims = join(dir, "shims");
    const calls = join(dir, "calls.log");
    await Bun.$`mkdir -p ${shims} ${home}`.quiet();
    for (const cmd of ["launchctl", "systemctl", "loginctl", "lsof", "claude", "npm"]) {
      const body = cmd === "systemctl" ? `echo "$0 $*" >> "${calls}"; [ "$2" = "is-active" ] && echo active; exit 0`
        : `echo "$0 $*" >> "${calls}"; exit 0`;
      await Bun.write(join(shims, cmd), `#!/bin/sh\n${body}\n`);
      await Bun.$`chmod +x ${join(shims, cmd)}`.quiet();
    }
    const proc = Bun.spawn([bin, "install"], {
      stdout: "pipe", stderr: "pipe",
      // (killExistingDaemon's /shutdown carries this sandbox's secret, so a real daemon refuses it)
      env: { PATH: `${shims}:/usr/bin:/bin`, HOME: home, POLARIS_HOME: join(home, ".polaris"), POLARIS_DAEMON_SECRET: "sek" },
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, out + err).toBe(0);

    const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf-8"));
    const cmd = (event: string) => settings.hooks[event][0].hooks[0].command;
    expect(cmd("PreToolUse")).toBe(`POLARIS_DAEMON_SECRET=sek "${bin}" hook capture`);
    expect(cmd("PostToolUse")).toBe(`POLARIS_DAEMON_SECRET=sek "${bin}" hook capture`);
    expect(cmd("SessionStart")).toBe(`POLARIS_DAEMON_SECRET=sek "${bin}" hook capture`);
    expect(cmd("SessionEnd")).toBe(`POLARIS_DAEMON_SECRET=sek "${bin}" hook capture`);
    expect(cmd("UserPromptSubmit")).toBe(`POLARIS_DAEMON_SECRET=sek "${bin}" hook prompt`);
    expect(cmd("Stop")).toBe(`POLARIS_DAEMON_SECRET=sek "${bin}" hook stop`);
    expect(settings.statusLine.command).toBe(`POLARIS_DAEMON_SECRET=sek "${bin}" hook statusline`);
    expect(existsSync(join(home, ".polaris", "hooks"))).toBe(false);

    const log = await readFile(calls, "utf-8");
    expect(log).toContain(`claude mcp add polaris -s user -e POLARIS_DAEMON_URL=http://127.0.0.1:4322 -e POLARIS_DAEMON_SECRET=sek -- ${bin} mcp`);
    expect(log).not.toContain("npm install");
    expect(await readFile(join(home, ".polaris", "bin", "run-daemon.sh"), "utf-8")).toContain(`exec "${bin}" daemon`);
  }, 30_000);

  test("mcp answers initialize and a tool call over stdio", async () => {
    reply = { connected: true, project: "pj", session: "s1", user: "user:m", hasCheckpoint: false };
    const proc = Bun.spawn([bin, "mcp"], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: env({ POLARIS_DAEMON_URL: `http://127.0.0.1:${stub.port}`, POLARIS_CC_SESSION_ID: "mcp-smoke", POLARIS_DAEMON_SECRET: "sek" }),
    });
    const send = (msg: unknown) => { proc.stdin.write(JSON.stringify(msg) + "\n"); proc.stdin.flush(); };
    const reader = proc.stdout.getReader();
    let buf = "";
    async function response(id: number): Promise<{ result?: any; error?: unknown }> {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        for (const line of buf.split("\n")) {
          try { const m = JSON.parse(line); if (m.id === id) return m; } catch { /* partial */ }
        }
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      throw new Error(`no response ${id}; got: ${buf}`);
    }
    try {
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
      const init = await response(1);
      expect(init.result.serverInfo).toBeDefined();
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "polaris_status", arguments: {} } });
      const call = await response(2);
      expect(call.result.content[0].text).toStartWith("Connected: #pj/s1 as user:m");
      expect(requests.some((r) => r.path === "/status/mcp-smoke" && r.headers.get("x-polaris-daemon-secret") === "sek")).toBe(true);
    } finally {
      proc.kill();
    }
  }, 20_000);
});
