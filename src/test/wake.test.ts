import { describe, it, expect, vi } from "vitest";
import {
  blockedAtEdge,
  cronHoldsOff,
  currentOrNextWindow,
  effectiveRetryCount,
  MIN_WAKE_RETRIES,
  fetchWithWakeRetry,
  EDGE_BACKOFF_MS,
  inEdgeBackoff,
  looksAsleep,
  parseWakeConfig,
  parseWakeWindows,
  RETRY_DELAY_MS,
  SCHEDULE_MAX_AGE_MS,
  shouldWakeForSchedule,
  type WakeSchedule,
} from "../../worker/wake";

describe("edge back-off", () => {
  const now = Date.parse("2026-11-13T12:00:00Z");

  it("holds off the cron's pings until the stored time passes", () => {
    expect(inEdgeBackoff(String(now + EDGE_BACKOFF_MS), now)).toBe(true);
    expect(inEdgeBackoff(String(now + EDGE_BACKOFF_MS), now + EDGE_BACKOFF_MS)).toBe(false);
  });

  it("pings as usual with nothing stored or something unreadable", () => {
    expect(inEdgeBackoff(null, now)).toBe(false);
    expect(inEdgeBackoff("", now)).toBe(false);
    expect(inEdgeBackoff("soon", now)).toBe(false);
  });

  it("keeps pinging through a refusal while a match window is open", () => {
    const blocked = String(now + EDGE_BACKOFF_MS);
    const window = { start: now - 60 * 60_000, end: now + 10 * 60_000 };
    const schedule: WakeSchedule = { fetchedAt: now, windows: [window] };
    expect(cronHoldsOff(blocked, schedule, now)).toBe(false);
    // The window closes before the back-off ends: the rest of it holds.
    expect(cronHoldsOff(blocked, schedule, window.end)).toBe(true);
  });

  it("holds off outside match windows, or with no schedule", () => {
    const blocked = String(now + EDGE_BACKOFF_MS);
    const later: WakeSchedule = { fetchedAt: now, windows: [{ start: now + 2 * 60 * 60_000, end: now + 3 * 60 * 60_000 }] };
    expect(cronHoldsOff(blocked, later, now)).toBe(true);
    expect(cronHoldsOff(blocked, null, now)).toBe(true);
    expect(cronHoldsOff(null, later, now)).toBe(false);
  });
});

describe("match windows", () => {
  const at = (iso: string) => Date.parse(iso);
  // Saturday: matches from 13:00 to ~23:00.
  const schedule: WakeSchedule = {
    fetchedAt: at("2026-10-10T08:00:00Z"),
    windows: [
      { start: at("2026-10-10T12:30:00Z"), end: at("2026-10-10T23:00:00Z") },
      { start: at("2026-10-11T12:30:00Z"), end: at("2026-10-11T22:00:00Z") },
    ],
  };

  it("wakes the backend during a window and lets it sleep outside one", () => {
    expect(shouldWakeForSchedule(schedule, at("2026-10-10T15:00:00Z"))).toBe(true);
    expect(shouldWakeForSchedule(schedule, at("2026-10-10T10:00:00Z"))).toBe(false);
    expect(shouldWakeForSchedule(schedule, at("2026-10-10T23:00:00Z"))).toBe(false);
  });

  it("wakes the backend when the schedule is missing or a day old", () => {
    expect(shouldWakeForSchedule(null, at("2026-10-10T10:00:00Z"))).toBe(true);
    expect(shouldWakeForSchedule(schedule, schedule.fetchedAt + SCHEDULE_MAX_AGE_MS)).toBe(true);
  });

  it("reports the window on now, or the next one", () => {
    expect(currentOrNextWindow(schedule, at("2026-10-10T15:00:00Z"))?.start).toBe(at("2026-10-10T12:30:00Z"));
    expect(currentOrNextWindow(schedule, at("2026-10-11T01:00:00Z"))?.start).toBe(at("2026-10-11T12:30:00Z"));
    expect(currentOrNextWindow(schedule, at("2026-10-12T01:00:00Z"))).toBeNull();
  });

  it("reads the backend's windows and rejects anything malformed", () => {
    expect(
      parseWakeWindows({ windows: [{ start: "2026-10-10T12:30:00Z", end: "2026-10-10T23:00:00Z" }] }),
    ).toEqual([{ start: at("2026-10-10T12:30:00Z"), end: at("2026-10-10T23:00:00Z") }]);
    expect(parseWakeWindows({ windows: [] })).toEqual([]);
    expect(parseWakeWindows({ windows: [{ start: "soon", end: "later" }] })).toBeNull();
    expect(parseWakeWindows({})).toBeNull();
  });

  it("accepts match windows as a mode", () => {
    expect(parseWakeConfig({ mode: "matchwindows", retryCount: 12 })).toEqual({ mode: "matchwindows", retryCount: 12 });
  });
});

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const loadingPage = () => new Response("<html>Waking up</html>", { status: 200, headers: { "content-type": "text/html" } });
const gateway = (status: number) => new Response("Bad gateway", { status, headers: { "content-type": "text/plain" } });

const deps = (responses: (Response | Error)[]) => {
  const fetch = vi.fn(async () => {
    const next = responses.shift()!;
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = vi.fn(async () => {});
  return { fetch, sleep };
};

const get = () => new Request("https://backend.test/api/weeks");
const post = () => new Request("https://backend.test/api/predictions", { method: "POST", body: "{}" });

describe("looksAsleep", () => {
  it("treats Render's loading page and bare gateway errors as asleep", () => {
    expect(looksAsleep(loadingPage(), false)).toBe(true);
    expect(looksAsleep(gateway(502), false)).toBe(true);
    expect(looksAsleep(gateway(503), false)).toBe(true);
  });

  it("trusts the backend's own JSON answers, including its 503s", () => {
    expect(looksAsleep(json(200), true)).toBe(false);
    expect(looksAsleep(json(503, { status: "unhealthy" }), true)).toBe(false);
    expect(looksAsleep(json(400), false)).toBe(false);
  });

  it("only retries a gateway timeout for requests that are safe to repeat", () => {
    expect(looksAsleep(gateway(504), true)).toBe(true);
    expect(looksAsleep(gateway(504), false)).toBe(false);
  });
});

describe("blockedAtEdge", () => {
  it("spots Cloudflare challenges and bare rate limits, but not the backend's own JSON 429", () => {
    const html429 = new Response("Too Many Requests", { status: 429, headers: { "content-type": "text/plain" } });
    const challenge = new Response("<html></html>", { status: 403, headers: { "cf-mitigated": "challenge" } });
    expect(blockedAtEdge(html429)).toBe(true);
    expect(blockedAtEdge(challenge)).toBe(true);
    expect(blockedAtEdge(json(429, { message: "Slow down" }))).toBe(false);
    expect(blockedAtEdge(loadingPage())).toBe(false);
  });
});

describe("fetchWithWakeRetry", () => {
  it("retries until the backend is up, then returns its answer", async () => {
    const d = deps([loadingPage(), new Error("connection refused"), gateway(502), json(200, { ok: true })]);
    const res = await fetchWithWakeRetry(get, 12, d);
    expect(await res.json()).toEqual({ ok: true });
    expect(d.fetch).toHaveBeenCalledTimes(4);
    expect(d.sleep).toHaveBeenCalledTimes(3);
    expect(d.sleep).toHaveBeenCalledWith(RETRY_DELAY_MS);
  });

  it("sends a fresh request (with its body) on every attempt", async () => {
    const d = deps([gateway(503), json(200)]);
    const make = vi.fn(post);
    await fetchWithWakeRetry(make, 3, d);
    expect(make).toHaveBeenCalledTimes(2);
  });

  it("gives up after the retry count with a message the app can show", async () => {
    const d = deps([gateway(503), gateway(503), gateway(503)]);
    const res = await fetchWithWakeRetry(get, 2, d);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "backend_waking" });
    expect(d.fetch).toHaveBeenCalledTimes(3); // the first try plus 2 retries
  });

  const challenge = () =>
    new Response("<html>Just a moment...</html>", {
      status: 429,
      headers: { "content-type": "text/html", "cf-mitigated": "challenge", "retry-after": "60" },
    });

  it("stops at once at Render's bot check, handing the app the address a person can tick it at (13/11/2026)", async () => {
    const d = deps([challenge(), json(200, { token: "t" })]);
    const res = await fetchWithWakeRetry(post, 24, d);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toMatchObject({ code: "human_check", wakeUrl: "https://backend.test/wake" });
    expect(d.fetch).toHaveBeenCalledTimes(1);
    expect(d.sleep).not.toHaveBeenCalled();
  });

  it("calls a bare rate limit busy: no checkbox clears that", async () => {
    const limited = new Response("Too Many Requests", { status: 429, headers: { "content-type": "text/plain" } });
    const res = await fetchWithWakeRetry(post, 24, deps([limited]));
    const body = await res.json();
    expect(body).toMatchObject({ code: "backend_busy" });
    expect(body.wakeUrl).toBeUndefined();
  });

  it("stops at the edge refusal even after waiting out a sleeping backend", async () => {
    const asleep = new Response("<html>waking</html>", { status: 503, headers: { "content-type": "text/html" } });
    const d = deps([asleep, challenge(), json(200)]);
    const res = await fetchWithWakeRetry(post, 24, d);
    expect(res.status).toBe(429);
    expect(d.fetch).toHaveBeenCalledTimes(2);
  });

  it("doesn't retry a real error from the backend", async () => {
    const d = deps([json(400, { message: "Invalid outcome" })]);
    const res = await fetchWithWakeRetry(post, 5, d);
    expect(res.status).toBe(400);
    expect(d.sleep).not.toHaveBeenCalled();
  });
});

describe("parseWakeConfig", () => {
  it("accepts the three modes with a retry count in range", () => {
    expect(parseWakeConfig({ mode: "retry", retryCount: 12 })).toEqual({ mode: "retry", retryCount: 12 });
    expect(parseWakeConfig({ mode: "none", retryCount: 1 })).toEqual({ mode: "none", retryCount: 1 });
  });

  it("rejects anything else", () => {
    expect(parseWakeConfig({ mode: "sometimes", retryCount: 5 })).toBeNull();
    expect(parseWakeConfig({ mode: "retry", retryCount: 0 })).toBeNull();
    expect(parseWakeConfig({ mode: "retry", retryCount: 31 })).toBeNull();
    expect(parseWakeConfig({ mode: "retry", retryCount: 2.5 })).toBeNull();
    expect(parseWakeConfig(null)).toBeNull();
  });
});

describe("effectiveRetryCount", () => {
  it("never waits less than a slow Render wake-up (~90s), but keeps a higher setting", () => {
    expect(effectiveRetryCount(5)).toBe(MIN_WAKE_RETRIES);
    expect(MIN_WAKE_RETRIES * 5).toBeGreaterThanOrEqual(110); // seconds, at the 5s retry delay
    expect(effectiveRetryCount(30)).toBe(30);
  });
});
