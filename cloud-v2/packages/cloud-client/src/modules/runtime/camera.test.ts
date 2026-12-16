import { describe, expect, test, mock } from "bun:test";

import type { HttpClient } from "../../http";
import { systemTimers, type CloudClientTimers } from "../../timers";
import { Camera } from "./camera";

describe("Camera", () => {
  test("settles multiple waiters for the same photo with a single completion", async () => {
    const timers = {
      ...systemTimers,
      setTimeout: mock((callback: () => void) => setTimeout(callback, 10)),
    };
    const camera = new Camera({ http: {} as HttpClient, timers });
    const first = camera.awaitPhotoReady("shared");
    const second = camera.awaitPhotoReady("shared");
    camera.handlePush({
      v: 2,
      type: "photo.ready",
      timestamp: Date.now(),
      payload: { requestId: "shared", readUrl: "https://photos.test/shared" },
    });

    const result = { requestId: "shared", readUrl: "https://photos.test/shared" };
    await expect(Promise.all([first, second])).resolves.toEqual([result, result]);
    expect(timers.setTimeout).toHaveBeenCalledTimes(1);
  });

  test("delivers a photo that finishes before the allocation response arrives", async () => {
    const http = {
      async post() {
        camera.handlePush({
          v: 2,
          type: "photo.ready",
          timestamp: Date.now(),
          payload: { requestId: "photo-early", readUrl: "https://photos.test/ready" },
        });
        return { requestId: "photo-early", uploadUrl: "https://upload", readUrl: "https://photos.test/initial" };
      },
    } as unknown as HttpClient;
    const camera = new Camera({
      http,
      timers: { ...systemTimers, setTimeout: (callback) => setTimeout(callback, 0) },
    });

    await expect(camera.requestPhoto()).resolves.toEqual({
      requestId: "photo-early",
      readUrl: "https://photos.test/ready",
    });
  });

  test("reports a photo error delivered between allocation and waiting", async () => {
    const camera = new Camera({
      http: {} as HttpClient,
      timers: { ...systemTimers, setTimeout: (callback) => setTimeout(callback, 0) },
    });
    camera.handlePush({
      v: 2,
      type: "photo.error",
      timestamp: Date.now(),
      payload: { requestId: "photo-early", reason: "Device disconnected" },
    });

    await expect(camera.awaitPhotoReady("photo-early")).rejects.toThrow("Device disconnected");
  });

  test("uses the injected scheduler for managed-photo timeouts", async () => {
    const timeoutHandle = { kind: "photo-timeout" };
    const cleared: unknown[] = [];
    const scheduledDelays: number[] = [];
    const timers: CloudClientTimers = {
      ...systemTimers,
      setTimeout(_callback, delayMs) {
        scheduledDelays.push(delayMs);
        return timeoutHandle;
      },
      clearTimeout(handle) {
        cleared.push(handle);
      },
    };
    const camera = new Camera({ http: {} as HttpClient, timers });

    const ready = camera.awaitPhotoReady("photo-1");
    camera.handlePush({
      v: 2,
      type: "photo.ready",
      timestamp: Date.now(),
      payload: { requestId: "photo-1", readUrl: "https://photos.test/photo-1" },
    });

    await expect(ready).resolves.toEqual({
      requestId: "photo-1",
      readUrl: "https://photos.test/photo-1",
    });
    expect(scheduledDelays).toEqual([30_000]);
    expect(cleared).toEqual([timeoutHandle]);
  });
});

test("allocates photo URLs without a request body", async () => {
  const result = { requestId: "photo-1", uploadUrl: "https://upload", readUrl: "https://read" };
  const post = mock(async (_path: string) => result);
  const camera = new Camera({ http: { post } as unknown as HttpClient });

  await expect(camera.startPhoto()).resolves.toEqual(result);
  expect(post.mock.calls).toEqual([["/api/camera/photo"]]);
});
