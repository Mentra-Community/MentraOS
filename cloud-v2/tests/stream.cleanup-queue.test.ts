import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { StreamRateLimitError } from "../packages/runtime/src/services/stream/stream-rate-limit.error";

const zadd = mock(async (..._args: unknown[]) => 1);
const zrem = mock(async (..._args: unknown[]) => 1);
const zrangebyscore = mock(async (..._args: unknown[]) => [] as string[]);
const zscore = mock(async (..._args: unknown[]) => "1" as string | null);
const hincrby = mock(async (..._args: unknown[]) => 1);
const get = mock(async (..._args: unknown[]) => null as string | null);
const set = mock(async (..._args: unknown[]) => "OK");
const hdel = mock(async (..._args: unknown[]) => 1);
const pipelineZadd = mock((..._args: unknown[]) => pipeline);
const pipelineExec = mock(async () => []);
const pipeline = { zadd: pipelineZadd, exec: pipelineExec };
const redis = { zadd, zrem, zrangebyscore, zscore, hincrby, hdel, get, set, pipeline: () => pipeline };

const provision = mock(async () => ({
  streamId: "input-1",
  ingest: { protocol: "rtmps" as const, url: "rtmps://example", streamKey: "key" },
  playback: { hls: "https://example/hls", dash: "https://example/dash" },
}));
const status = mock(async () => ({ streamId: "input-1", isConnected: false }));
const stop = mock(async () => ({ recordings: 0, input: "retained" as const }));
const reclaim = mock(async () => ({ recordings: 1, input: "deleted" as const }));
const provider = { name: "test", provision, status, stop, reclaim };

mock.module("../packages/runtime/src/clients/redis.client", () => ({ getRedis: () => redis }));
mock.module(
  "../packages/runtime/src/services/stream/providers/cloudflare-stream.provider",
  () => ({ createCloudflareStreamProvider: () => provider }),
);

let streamService: typeof import("../packages/runtime/src/services/stream/stream.service");

beforeAll(async () => {
  streamService = await import("../packages/runtime/src/services/stream/stream.service");
});

beforeEach(() => {
  for (const fn of [
    zadd,
    zrem,
    zrangebyscore,
    zscore,
    hincrby,
    hdel,
    get,
    set,
    pipelineZadd,
    pipelineExec,
    provision,
    status,
    stop,
    reclaim,
  ]) {
    fn.mockClear();
  }
  zrangebyscore.mockResolvedValue([]);
  stop.mockResolvedValue({ recordings: 0, input: "retained" });
  reclaim.mockResolvedValue({ recordings: 1, input: "deleted" });
  hincrby.mockResolvedValue(1);
  zscore.mockResolvedValue("1");
  process.env.CLOUD_CORE_ENVIRONMENT = "dev";
  streamService.resetStreamProvider();
  // Clears a rate-limit pause a previous test may have set.
  streamService.stopStreamSweepLoop();
});

const savedEnvironment = process.env.CLOUD_CORE_ENVIRONMENT;
afterEach(() => {
  if (savedEnvironment === undefined) delete process.env.CLOUD_CORE_ENVIRONMENT;
  else process.env.CLOUD_CORE_ENVIRONMENT = savedEnvironment;
  streamService.stopStreamSweepLoop();
});

describe("managed stream cleanup queue", () => {
  test("provision registers every input before returning it", async () => {
    const before = Date.now();

    const result = await streamService.provisionStream("user-1", {});

    expect(result.streamId).toBe("input-1");
    expect(zadd).toHaveBeenCalledTimes(1);
    const [key, cleanupAt, member] = zadd.mock.calls[0]!;
    expect(key).toBe("managed-stream:dev:cleanup");
    expect(cleanupAt as number).toBeGreaterThanOrEqual(before + 6 * 60 * 60 * 1000);
    expect(member).toBe("reclaim:input-1");
  });

  test("provision reclaims an input when it cannot register recovery", async () => {
    zadd.mockRejectedValueOnce(new Error("redis unavailable"));

    await expect(streamService.provisionStream("user-1", {})).rejects.toThrow(
      "redis unavailable",
    );

    expect(reclaim).toHaveBeenCalledWith("input-1");
  });

  test("an explicit stop pulls deferred cleanup forward", async () => {
    const before = Date.now();

    await streamService.stopStream("input-1");

    expect(zrem).not.toHaveBeenCalled();
    const [, retryAt, member, reclaimAt, reclaimMember] = zadd.mock.calls[0]!;
    expect(retryAt as number).toBeGreaterThanOrEqual(before + 60 * 1000);
    expect(member).toBe("stop:input-1");
    // Reclaim deletes an input with no recording, so it waits the full grace
    // period after the stop, even when the stream outlived the first one.
    expect(reclaimAt as number).toBeGreaterThanOrEqual(before + 6 * 60 * 60 * 1000);
    expect(reclaimMember).toBe("reclaim:input-1");
  });

  test("successful status polling refreshes the inactivity deadline", async () => {
    const before = Date.now();

    await streamService.streamStatus("input-1");

    const [key, mode, cleanupAt, member] = zadd.mock.calls[0]!;
    expect(key).toBe("managed-stream:dev:cleanup");
    expect(mode).toBe("XX");
    expect(cleanupAt as number).toBeGreaterThanOrEqual(before + 6 * 60 * 60 * 1000);
    expect(member).toBe("reclaim:input-1");
  });

  test("a late status refresh cannot overwrite an explicit-stop retry", async () => {
    await streamService.stopStream("input-1");
    await streamService.streamStatus("input-1");

    expect(zadd.mock.calls[0]?.[2]).toBe("stop:input-1");
    expect(zadd.mock.calls[1]).toEqual([
      "managed-stream:dev:cleanup",
      "XX",
      expect.any(Number),
      "reclaim:input-1",
    ]);
  });

  test("completed explicit cleanup removes the queue entry", async () => {
    stop.mockResolvedValueOnce({ recordings: 1, input: "deleted" });

    await streamService.stopStream("input-1");

    expect(zrem).toHaveBeenCalledWith("managed-stream:dev:cleanup", "reclaim:input-1", "stop:input-1");
  });

  test("a sweep reschedules due inputs before removing reclaimed entries", async () => {
    zrangebyscore.mockResolvedValue(["reclaim:input-1"]);

    const result = await streamService.sweepStreamsOnce();

    expect(zrangebyscore).toHaveBeenCalledTimes(1);
    expect(pipelineZadd).toHaveBeenCalledWith(
      "managed-stream:dev:cleanup",
      expect.any(Number),
      "reclaim:input-1",
    );
    expect(reclaim).toHaveBeenCalledWith("input-1");
    expect(zrem).toHaveBeenCalledWith(
      "managed-stream:dev:cleanup",
      "reclaim:input-1",
      "stop:input-1",
    );
    expect(result).toEqual({ recordings: 1, inputs: 1 });
  });

  test("a stop retry preserves an empty input instead of reclaiming it early", async () => {
    zrangebyscore.mockResolvedValue(["stop:input-1"]);

    const result = await streamService.sweepStreamsOnce();

    expect(stop).toHaveBeenCalledWith("input-1");
    expect(reclaim).not.toHaveBeenCalled();
    expect(pipelineZadd).toHaveBeenCalledWith(
      "managed-stream:dev:cleanup",
      expect.any(Number),
      "stop:input-1",
    );
    expect(zrem).not.toHaveBeenCalled();
    expect(result).toEqual({ recordings: 0, inputs: 0 });
  });

  test("stop retries back off instead of running every minute", async () => {
    zrangebyscore.mockResolvedValue(["stop:input-1"]);
    hincrby.mockResolvedValue(3);
    const before = Date.now();

    await streamService.sweepStreamsOnce();

    const [key, mode, retryAt, member] = zadd.mock.calls.at(-1)!;
    expect([key, mode, member]).toEqual(["managed-stream:dev:cleanup", "XX", "stop:input-1"]);
    expect(retryAt as number).toBeGreaterThanOrEqual(before + 8 * 60 * 1000);
    expect(zrem).not.toHaveBeenCalled();
  });

  test("a stop that keeps finding nothing is handed to reclaim", async () => {
    zrangebyscore.mockResolvedValue(["stop:input-1"]);
    hincrby.mockResolvedValue(5);

    await streamService.sweepStreamsOnce();

    // The reclaim entry is there from provisioning, and the stop renewed it.
    expect(zrem.mock.calls).toEqual([["managed-stream:dev:cleanup", "stop:input-1"]]);
    expect(zadd).not.toHaveBeenCalled();
  });

  test("a failing stop keeps trying longer than an empty one, since the input may still be on", async () => {
    zrangebyscore.mockResolvedValue(["stop:input-1"]);
    stop.mockRejectedValueOnce(new Error("disable failed"));
    hincrby.mockResolvedValue(9);

    await streamService.sweepStreamsOnce();

    expect(zadd.mock.calls.at(-1)?.[3]).toBe("stop:input-1");
    expect(zrem).not.toHaveBeenCalled();

    // It still ends. The reclaim entry stays and can finish the job.
    stop.mockRejectedValueOnce(new Error("disable failed"));
    hincrby.mockResolvedValue(12);
    await streamService.sweepStreamsOnce();
    expect(zrem.mock.calls).toEqual([["managed-stream:dev:cleanup", "stop:input-1"]]);
  });

  test("a 429 ends the sweep and holds the next one for Retry-After", async () => {
    zrangebyscore.mockResolvedValue(["reclaim:a", "reclaim:b", "stop:c"]);
    reclaim.mockRejectedValueOnce(new StreamRateLimitError("600"));
    const realNow = Date.now;
    const start = realNow();

    try {
      await streamService.sweepStreamsOnce();
      expect(reclaim).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
      // A rate limit says nothing about the stream, so it is not an attempt.
      expect(hincrby).not.toHaveBeenCalled();

      Date.now = () => start + 9 * 60 * 1000;
      await streamService.sweepStreamsOnce();
      expect(reclaim).toHaveBeenCalledTimes(1);

      Date.now = () => start + 11 * 60 * 1000;
      await streamService.sweepStreamsOnce();
      expect(reclaim).toHaveBeenCalledTimes(3);
    } finally {
      Date.now = realNow;
    }
  });

  test("an input from another environment, or of unknown ownership, is never queued or deleted", async () => {
    const streams = new Map([
      ["managed-stream:prod:cleanup", "reclaim:prod-input"],
      ["managed-stream:staging:cleanup", "stop:staging-input"],
      // Earlier builds: every environment in one queue.
      ["managed-stream:cleanup", "reclaim:unknown-input"],
    ]);
    zrangebyscore.mockImplementation(async (key) => [streams.get(key as string)].filter((m) => m !== undefined));
    zscore.mockImplementation(async (key, member) => (streams.get(key as string) === member ? "1" : null));

    await streamService.sweepStreamsOnce();
    for (const id of ["prod-input", "staging-input", "unknown-input"]) await streamService.stopStream(id);

    expect(stop).not.toHaveBeenCalled();
    expect(reclaim).not.toHaveBeenCalled();
    for (const write of [zadd, pipelineZadd, zrem, hincrby, hdel]) expect(write).not.toHaveBeenCalled();

    // The same queue is worked by the environment that owns it.
    process.env.CLOUD_CORE_ENVIRONMENT = "prod";
    await streamService.sweepStreamsOnce();
    expect(reclaim.mock.calls).toEqual([["prod-input"]] as never);
  });
});
