/**
 * @fileoverview Stream cleanup against Cloudflare's rate limit.
 *
 * Runs the real service and the real Cloudflare provider on an in-memory Redis
 * and a fake Cloudflare that counts every request it receives.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const QUEUE = "managed-stream:dev:cleanup";

// === In-memory Redis: only what the service uses ===

const zsets = new Map<string, Map<string, number>>();
const hashes = new Map<string, Map<string, number>>();
const strings = new Map<string, { value: string; expiresAt: number }>();
const zset = (key: string) => zsets.get(key) ?? zsets.set(key, new Map()).get(key)!;
const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
let hangRedisSet = false;

const redis = {
  async zadd(key: string, ...args: Array<string | number>) {
    const onlyExisting = args[0] === "XX";
    const pairs = onlyExisting ? args.slice(1) : args;
    for (let i = 0; i < pairs.length; i += 2) {
      const member = String(pairs[i + 1]);
      if (!onlyExisting || zset(key).has(member)) zset(key).set(member, Number(pairs[i]));
    }
    return 1;
  },
  async zrem(key: string, ...members: string[]) {
    return members.filter((member) => zset(key).delete(member)).length;
  },
  async zscore(key: string, member: string) {
    return zset(key).get(member)?.toString() ?? null;
  },
  async zrangebyscore(key: string, _min: string, max: number, _limit: string, _o: number, n: number) {
    return [...zset(key)]
      .filter(([, score]) => score <= max)
      .sort((a, b) => a[1] - b[1])
      .slice(0, n)
      .map(([member]) => member);
  },
  async hincrby(key: string, field: string, by: number) {
    const next = (hash(key).get(field) ?? 0) + by;
    hash(key).set(field, next);
    return next;
  },
  async hdel(key: string, ...fields: string[]) {
    return fields.filter((field) => hash(key).delete(field)).length;
  },
  async get(key: string) {
    const entry = strings.get(key);
    return entry && entry.expiresAt > Date.now() ? entry.value : null;
  },
  set(key: string, value: string, _px: string, ttl: number) {
    if (hangRedisSet) return new Promise<string>(() => undefined);
    strings.set(key, { value, expiresAt: Date.now() + ttl });
    return Promise.resolve("OK");
  },
  pipeline() {
    const jobs: Array<() => Promise<unknown>> = [];
    const chain = {
      zadd: (key: string, ...args: Array<string | number>) => {
        jobs.push(() => redis.zadd(key, ...args));
        return chain;
      },
      exec: () => Promise.all(jobs.map((job) => job())),
    };
    return chain;
  },
};

mock.module("../packages/runtime/src/clients/redis.client", () => ({ getRedis: () => redis }));

// === Fake Cloudflare ===

type Mode = "ok" | "limit-cleanup" | "limit-all";
let mode: Mode = "ok";
let retryAfter: string | null = "120";
let inputState = { enabled: true, status: "client_disconnect" };
let videos: Array<{ uid: string; status: { state: string } }> = [];
let calls: string[] = [];
let holdCleanup: Promise<void> | null = null;

/** Cloudflare's 429 can carry the JSON body `null`. */
const limited = () =>
  new Response("null", { status: 429, headers: retryAfter ? { "Retry-After": retryAfter } : {} });

const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input)).pathname;
  const method = init?.method ?? "GET";
  const creating = method === "POST" && path.endsWith("/live_inputs");
  calls.push(creating ? "create" : `${method} ${path.split("/stream/")[1]}`);
  if (!creating && holdCleanup) await holdCleanup;
  if (mode === "limit-all" || (mode === "limit-cleanup" && !creating)) return limited();
  if (creating) return Response.json({ success: true, result: { uid: "new-input" } });
  if (path.endsWith("/videos")) return Response.json({ success: true, result: videos });
  return Response.json({ success: true, result: { uid: "x", ...inputState } });
}) as typeof fetch;

// === Clock and setup ===

const realFetch = globalThis.fetch;
const realNow = Date.now;
const saved = { ...process.env };
let now = 0;
let service: typeof import("../packages/runtime/src/services/stream/stream.service");

const START = Date.parse("2026-01-01T00:00:00Z");
const cleanupCalls = () => calls.filter((call) => call !== "create");

/** Run the sweep once a minute, as the loop does. */
async function sweepFor(ms: number) {
  for (const end = now + ms; now < end; now += MINUTE) await service.sweepStreamsOnce();
}

function fillQueue(count: number, action = "reclaim") {
  for (let i = 0; i < count; i += 1) zset(QUEUE).set(`${action}:input-${i}`, START - 1);
}

beforeAll(async () => {
  service = await import("../packages/runtime/src/services/stream/stream.service");
});

beforeEach(() => {
  for (const store of [zsets, hashes, strings]) store.clear();
  mode = "ok";
  retryAfter = "120";
  inputState = { enabled: true, status: "client_disconnect" };
  videos = [];
  calls = [];
  holdCleanup = null;
  hangRedisSet = false;
  now = START;
  Date.now = () => now;
  globalThis.fetch = fakeFetch;
  process.env.CLOUD_CORE_ENVIRONMENT = "dev";
  process.env.STREAM_PROVIDER = "cloudflare";
  process.env.CF_STREAM_ACCOUNT_ID = "acct";
  process.env.CF_STREAM_API_TOKEN = "token";
  service.resetStreamProvider();
  service.stopStreamSweepLoop();
});

afterEach(() => {
  service.stopStreamSweepLoop();
  Date.now = realNow;
  globalThis.fetch = realFetch;
  for (const key of ["CLOUD_CORE_ENVIRONMENT", "STREAM_PROVIDER", "CF_STREAM_ACCOUNT_ID", "CF_STREAM_API_TOKEN"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("a full cleanup queue", () => {
  test("drains without using more than a sixth of the limit in any five minutes", async () => {
    fillQueue(500);

    for (let window = 0; window < 10; window += 1) {
      const before = calls.length;
      await sweepFor(5 * MINUTE);
      expect(calls.length - before).toBeGreaterThan(0);
      expect(calls.length - before).toBeLessThanOrEqual(200);
    }

    expect(zset(QUEUE).size).toBe(0);
  });

  test("costs one request per Retry-After while Cloudflare refuses everything", async () => {
    fillQueue(500);
    mode = "limit-all";
    retryAfter = "900";

    await sweepFor(HOUR);

    expect(calls.length).toBeLessThanOrEqual(4);
    expect(zset(QUEUE).size).toBe(500);
  });

  test("is worked through once the limit clears", async () => {
    fillQueue(50);
    mode = "limit-all";
    await sweepFor(10 * MINUTE);
    mode = "ok";
    await sweepFor(30 * MINUTE);

    expect(zset(QUEUE).size).toBe(0);
  });
});

describe("the pause after a 429", () => {
  test("lasts at least as long as Retry-After, however long that is", async () => {
    fillQueue(1);
    mode = "limit-all";
    retryAfter = String(2 * 60 * 60);

    await sweepFor(2 * HOUR);
    expect(calls.length).toBe(1);

    await sweepFor(MINUTE);
    expect(calls.length).toBe(2);
  });

  test("grows while Cloudflare keeps refusing, even when Retry-After stays short", async () => {
    fillQueue(500);
    mode = "limit-all";
    retryAfter = "1";

    await sweepFor(HOUR);
    const firstHour = calls.length;
    await sweepFor(5 * HOUR);

    // 1, 2, 4, 8, 16 and 32 minutes, then hourly.
    expect(firstHour).toBe(6);
    expect(calls.length - firstHour).toBe(5);
  });

  test("survives a restart", async () => {
    fillQueue(1);
    mode = "limit-all";
    retryAfter = "600";
    await service.sweepStreamsOnce();

    // What a new process starts with: nothing in memory, the same Redis.
    service.stopStreamSweepLoop();
    await sweepFor(9 * MINUTE);

    expect(calls.length).toBe(1);
  });
});

describe("an input that is already off", () => {
  test("is deleted when nothing is left, though Cloudflare still calls it connected", async () => {
    fillQueue(1);
    inputState = { enabled: false, status: "connected" };

    await service.sweepStreamsOnce();

    expect(calls.some((call) => call.startsWith("PUT"))).toBe(false);
    expect(zset(QUEUE).size).toBe(0);
  });

  test("is given up when its recording never finishes", async () => {
    fillQueue(1);
    inputState = { enabled: false, status: "connected" };
    videos = [{ uid: "stuck", status: { state: "inprogress" } }];

    await sweepFor(4 * 24 * HOUR);
    const total = calls.length;
    await sweepFor(24 * HOUR);

    // Twelve tries of two requests each, then nothing.
    expect(total).toBe(24);
    expect(calls.length).toBe(total);
    expect(zset(QUEUE).size).toBe(0);
    expect(hash("managed-stream:dev:cleanup-attempts").size).toBe(0);
  });
});

test("an input someone may be publishing to is checked hourly and never given up", async () => {
  fillQueue(1);
  inputState = { enabled: true, status: "connected" };

  await sweepFor(5 * 24 * HOUR);

  expect(calls.length).toBe(5 * 24);
  expect(calls.every((call) => call.startsWith("GET"))).toBe(true);
  expect(zset(QUEUE).size).toBe(1);
});

describe("a new stream", () => {
  test("starts while cleanup is paused by the rate limit", async () => {
    fillQueue(500);
    mode = "limit-cleanup";
    await service.sweepStreamsOnce();
    expect(cleanupCalls().length).toBe(1);

    const stream = await service.provisionStream("user-1", {});

    expect(stream.streamId).toBe("new-input");
    expect(calls.filter((call) => call === "create").length).toBe(1);
    expect(zset(QUEUE).has("reclaim:new-input")).toBe(true);
    // Starting it does not wake cleanup either.
    await sweepFor(MINUTE);
    expect(cleanupCalls().length).toBe(1);
  });

  test("does not wait for a sweep that is still running", async () => {
    fillQueue(500);
    let release = () => {};
    holdCleanup = new Promise((resolve) => (release = resolve));
    const sweep = service.sweepStreamsOnce();

    const stream = await service.provisionStream("user-1", {});

    expect(stream.streamId).toBe("new-input");
    release();
    await sweep;
  });

  test("that meets the limit fails at once with a clear reason, and cleanup stands aside", async () => {
    fillQueue(500);
    mode = "limit-all";
    // The answer must not wait for Redis to store the pause.
    hangRedisSet = true;

    const error = await service.provisionStream("user-1", {}).catch((err) => err);

    expect(error.name).toBe("StreamRateLimitError");
    expect(error.message).toBe("stream provider rate limit reached");
    expect(calls).toEqual(["create"]);

    mode = "ok";
    await sweepFor(2 * MINUTE);
    expect(calls).toEqual(["create"]);
    // The next person can start a stream during that pause.
    await expect(service.provisionStream("user-2", {})).resolves.toMatchObject({ streamId: "new-input" });
  });
});
