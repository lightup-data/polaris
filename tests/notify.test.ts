import { describe, expect, test, afterEach } from "bun:test";
import { Notifier, notificationsEnabled, type NotifyInput } from "../src/notify";

const MIN = 60_000;
const base = (over: Partial<NotifyInput> = {}): NotifyInput => ({ now: 0, serverDownSince: null, sessions: [], logins: [], ...over });
const setup = (rateLimitMs?: number) => {
  const sent: string[] = [];
  return { sent, n: new Notifier((m) => sent.push(m), rateLimitMs) };
};

describe("server unreachable", () => {
  test("fires once after 3 min down, not while it stays down, and once on recovery", () => {
    const { sent, n } = setup();
    n.evaluate(base({ now: 2 * MIN, serverDownSince: 0 })); // under 3 min
    expect(sent).toHaveLength(0);
    n.evaluate(base({ now: 3 * MIN, serverDownSince: 0 }));
    n.evaluate(base({ now: 10 * MIN, serverDownSince: 0 }));
    expect(sent).toEqual(["Polaris server unreachable — your events are queued and will sync when it's back."]);
    n.evaluate(base({ now: 11 * MIN, serverDownSince: null }));
    expect(sent[1]).toBe("Polaris server is back — queued events are syncing.");
  });

  test("a short blip that recovers before 3 min stays silent (no recovery message either)", () => {
    const { sent, n } = setup();
    n.evaluate(base({ now: MIN, serverDownSince: 0 }));
    n.evaluate(base({ now: 2 * MIN, serverDownSince: null }));
    expect(sent).toHaveLength(0);
  });

  test("rate limit: flapping within the hour notifies once per kind", () => {
    const { sent, n } = setup();
    for (let i = 0; i < 4; i++) {
      const t = i * 10 * MIN;
      n.evaluate(base({ now: t + 4 * MIN, serverDownSince: t }));
      n.evaluate(base({ now: t + 5 * MIN, serverDownSince: null }));
    }
    expect(sent.filter((m) => m.includes("unreachable"))).toHaveLength(1);
    expect(sent.filter((m) => m.includes("is back"))).toHaveLength(1);
  });
});

describe("events not syncing", () => {
  test("fires once at 10 min drift, re-arms only after the queue drains", () => {
    const { sent, n } = setup(0); // isolate from the rate limit
    const s = (driftSec: number | null, queued = 5) => base({ sessions: [{ key: "bedrock/mobile", driftSec, queued }] });
    n.evaluate(s(9 * 60));
    expect(sent).toHaveLength(0);
    n.evaluate(s(10 * 60));
    n.evaluate(s(30 * 60, 9));
    expect(sent).toEqual(["Events from #bedrock/mobile aren't syncing (5 queued, 10m behind)."]);
    n.evaluate(s(null)); // drained
    n.evaluate(s(12 * 60, 2)); // new episode
    expect(sent).toHaveLength(2);
  });
});

describe("login expiry", () => {
  const login = (expiresAt: number | null, local = false) => base({ now: 0, logins: [{ profile: "prod", email: "me@work.com", expiresAt, local }] });

  test("expiring within 24h, then expired: one notification each, never repeated", () => {
    const { sent, n } = setup(0);
    n.evaluate(login(30 * 24 * 60 * MIN));
    expect(sent).toHaveLength(0);
    n.evaluate(login(5 * 60 * MIN));
    n.evaluate(login(4 * 60 * MIN));
    expect(sent).toEqual(["Polaris login for me@work.com expires in 5h — run: polaris login --profile prod"]);
    n.evaluate(login(-MIN));
    n.evaluate(login(-2 * MIN));
    expect(sent[1]).toBe("Polaris login for me@work.com expired — run: polaris login --profile prod");
    expect(sent).toHaveLength(2);
  });

  test("localhost server → --local in the re-login hint", () => {
    const { sent, n } = setup();
    n.evaluate(login(-MIN, true));
    expect(sent[0]).toContain("polaris login --local --profile prod");
  });
});

describe("opt-out", () => {
  afterEach(() => { delete process.env.POLARIS_NOTIFICATIONS; });
  test("config notifications:false or POLARIS_NOTIFICATIONS=off disables; default on", () => {
    expect(notificationsEnabled(null)).toBe(true);
    expect(notificationsEnabled({})).toBe(true);
    expect(notificationsEnabled({ notifications: false })).toBe(false);
    process.env.POLARIS_NOTIFICATIONS = "off";
    expect(notificationsEnabled({})).toBe(false);
  });
});
