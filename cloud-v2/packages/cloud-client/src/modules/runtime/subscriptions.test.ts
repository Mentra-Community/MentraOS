import { describe, expect, test } from "bun:test";

import type { HttpClient } from "../../http";
import { systemTimers, type CloudClientTimers } from "../../timers";
import { Subscriptions } from "./subscriptions";

describe("Subscriptions", () => {
  test("stops when the cloud keeps rejecting the corrected subscription version", async () => {
    const versions: number[] = [];
    const http = {
      async put(_path: string, body: { version: number }) {
        versions.push(body.version);
        return versions.length < 3
          ? { applied: false, version: 41, reason: "stale-version" }
          : { applied: true, version: body.version, reason: null };
      },
    } as unknown as HttpClient;
    const subscriptions = new Subscriptions({ http });

    await expect(subscriptions.set([], "session-1")).rejects.toThrow("rejected the corrected");
    expect(versions).toEqual([1, 42]);

    await subscriptions.set([], "session-1");
    expect(versions).toEqual([1, 42, 43]);
  });

  test("ignores malformed counters and can still send the next update", async () => {
    const versions: number[] = [];
    const http = {
      async put(_path: string, body: { version: number }) {
        versions.push(body.version);
        return versions.length === 1
          ? { applied: false, version: undefined, reason: "stale-version" }
          : { applied: true, version: body.version, reason: null };
      },
    } as unknown as HttpClient;
    const subscriptions = new Subscriptions({ http });

    await expect(subscriptions.set([], "session-1")).rejects.toThrow("an invalid");
    await subscriptions.set([], "session-1");

    expect(versions).toEqual([1, 2]);
  });

  test("uses the injected scheduler for stale-session retries", async () => {
    const scheduledDelays: number[] = [];
    const timers: CloudClientTimers = {
      ...systemTimers,
      setTimeout(callback, delayMs) {
        scheduledDelays.push(delayMs);
        callback();
        return { kind: "subscription-retry" };
      },
    };
    let calls = 0;
    const http = {
      async put() {
        calls += 1;
        return calls === 1
          ? { applied: false, version: 1, reason: "stale-session" }
          : { applied: true, version: 1, reason: null };
      },
    } as unknown as HttpClient;
    const subscriptions = new Subscriptions({ http, timers });

    await subscriptions.set([{ kind: "transcription", language: { mode: "auto" } }], "session-1");

    expect(calls).toBe(2);
    expect(scheduledDelays).toEqual([5_000]);
  });
});
