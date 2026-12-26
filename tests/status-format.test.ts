import { describe, expect, test, afterAll } from "bun:test";
import { formatStatus } from "../src/status-format";

const NOW = Date.parse("2026-11-10T12:00:00Z");
const DAY = 86_400_000;

describe("formatStatus (/polaris status)", () => {
  test("connected, in sync", () => {
    expect(formatStatus({
      connected: true, project: "bedrock", session: "main", user: "user:manu", account: "me@home.com",
      slackChannel: "bedrock", lastEventAge: 300, drift: null, serverDownFor: null,
      accountProfile: "me@home.com", accountServer: "https://api.withpolaris.ai", accountExpiresAt: NOW + 29 * DAY,
    }, NOW)).toBe([
      "Connected: #bedrock/main as user:manu — account: me@home.com",
      "Last event: 5m ago",
      "Sync: in sync",
      "Server: reachable",
      "Login: valid, expires in 29d",
    ].join("\n"));
  });

  test("connected, drifting, server down, login expiring; Slack shown when it differs", () => {
    expect(formatStatus({
      connected: true, project: "pj", session: "s1", user: "user:manu", account: "me@work.com", slackChannel: "pj-floor",
      lastEventAge: 900, drift: { driftSec: 840, queued: 12 }, serverDownFor: 420,
      accountProfile: "work", accountServer: "https://api.withpolaris.ai", accountExpiresAt: NOW + 2 * DAY,
    }, NOW)).toBe([
      "Connected: #pj/s1 as user:manu — account: me@work.com (Slack #pj-floor)",
      "Last event: 15m ago",
      "Sync: 12 queued, 14m behind",
      "Server: UNREACHABLE for 7m — events queued",
      "Login: valid, expires in 2d",
    ].join("\n"));
  });

  test("expired login names the fix (--local for localhost)", () => {
    const out = formatStatus({
      connected: false, account: "me@dev.com", accountSource: "default",
      accountProfile: "local", accountServer: "http://localhost:4321", accountExpiresAt: NOW - DAY,
    }, NOW);
    expect(out).toContain("Login: EXPIRED — run: polaris login --local --profile local");
  });

  test("not connected: default vs chosen for this session; no account", () => {
    expect(formatStatus({ connected: false, account: "me@work.com", accountSource: "default" }, NOW))
      .toStartWith("Not connected — would join with account: me@work.com (default)");
    expect(formatStatus({ connected: false, account: "me@home.com", accountSource: "selected" }, NOW))
      .toStartWith("Not connected — would join with account: me@home.com (chosen for this session)");
    expect(formatStatus({ connected: false, account: null, accountSource: null }, NOW))
      .toStartWith("Not connected — no account — run: polaris login");
  });
});

// End to end: the real MCP server answers polaris_status over stdio from a stub daemon
let reply: unknown = {};
const stub = Bun.serve({ port: 0, fetch: () => Response.json(reply) });
afterAll(() => stub.stop(true));

async function callStatus(): Promise<string> {
  const proc = Bun.spawn([process.execPath, `${import.meta.dir}/../src/client/client.ts`], {
    stdin: "pipe", stdout: "pipe", stderr: "ignore",
    env: { ...process.env, POLARIS_DAEMON_URL: `http://127.0.0.1:${stub.port}`, POLARIS_DAEMON_SECRET: "x", POLARIS_CC_SESSION_ID: "s-test" },
  });
  const send = (m: unknown) => proc.stdin.write(JSON.stringify(m) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "polaris_status", arguments: {} } });
  const reader = proc.stdout.getReader();
  let buf = "";
  let out = "";
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !out) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
    const line = buf.split("\n").find((l) => l.includes('"id":2'));
    if (line) out = JSON.parse(line).result.content[0].text;
  }
  proc.stdin.end();
  proc.kill();
  return out;
}

describe("polaris_status over MCP", () => {
  test("reports connection, sync, server and login from the daemon", async () => {
    reply = {
      connected: true, project: "bedrock", session: "main", user: "user:manu", account: "me@home.com",
      lastEventAge: 30, drift: null, serverDownFor: null, accountExpiresAt: Date.now() + 20 * DAY,
    };
    const out = await callStatus();
    expect(out).toContain("Connected: #bedrock/main as user:manu — account: me@home.com");
    expect(out).toContain("Sync: in sync");
    expect(out).toContain("Server: reachable");
    expect(out).toContain("Login: valid, expires in");
  }, 20_000);
});
