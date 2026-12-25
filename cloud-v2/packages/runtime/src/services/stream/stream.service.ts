/**
 * @fileoverview Live-stream provisioning abstraction for managed stream.
 *
 * Managed stream provisions a real live video stream on a provider and returns
 * the ingest (where the device pushes) and playback (where viewers watch)
 * coordinates. Unlike blob storage there is no local-real equivalent (you can't
 * stand up a real RTMP ingest + HLS playback with no dependency), so the only
 * provider today is Cloudflare Stream. With no provider configured, provisioning
 * fails loudly rather than returning fake coordinates.
 *
 * Provider is chosen by `STREAM_PROVIDER` (default "cloudflare").
 *
 * Spec: docs/issues/002-cloud-runtime/camera/spec.md ("Managed stream").
 */

import type { ManagedStream, StreamOptions, StreamStatusResult } from "@mentra/cloud-protocol/camera";
import { createLogger } from "@mentra/cloud-shared";
import { getRedis } from "../../clients/redis.client";
import { createCloudflareStreamProvider } from "./providers/cloudflare-stream.provider";
import { StreamRateLimitError } from "./stream-rate-limit.error";

const logger = createLogger("audio").child({ service: "stream.service" });

export interface StreamProvider {
  readonly name: string;
  provision(mentraUserId: string, opts: StreamOptions): Promise<ManagedStream>;
  status(streamId: string): Promise<StreamStatusResult>;
  stop(streamId: string): Promise<StreamCleanupResult>;
  /**
   * Reclaim a known abandoned input. Unlike an explicit stop, an empty
   * recording list is terminal because the queue's grace period has elapsed.
   */
  reclaim?(streamId: string): Promise<StreamCleanupResult>;
}

export interface StreamCleanupResult {
  recordings: number;
  input: "deleted" | "retained" | "missing";
  /** Retained because someone may still be publishing, so nothing was tried. */
  live?: boolean;
}

let provider: StreamProvider | null = null;

/** The configured stream provider, or throws if none is configured. */
export function getStreamProvider(): StreamProvider {
  if (provider) return provider;
  const kind = process.env.STREAM_PROVIDER ?? "cloudflare";
  if (kind === "cloudflare") {
    provider = createCloudflareStreamProvider();
    return provider;
  }
  throw new Error(`unknown STREAM_PROVIDER: ${kind}`);
}

/** Test/boot hook: reset the cached provider. */
export function resetStreamProvider(): void {
  provider = null;
}

// === Managed stream lifecycle ===

/**
 * Environments can share a Redis database and a Cloudflare account, and an
 * input does not say which one made it. Each environment therefore keeps its
 * own queue of the streams it provisioned, and cleanup touches nothing else.
 * The unscoped `managed-stream:cleanup` of earlier builds mixes environments,
 * so it is never read.
 */
function environmentKey(name: string): string {
  const environment = process.env.CLOUD_CORE_ENVIRONMENT?.trim().toLowerCase() || "local";
  return `managed-stream:${environment}:${name}`;
}
const cleanupQueueKey = () => environmentKey("cleanup");
/** Hash of queue member -> tries that did not finish the job. */
const attemptsKey = () => environmentKey("cleanup-attempts");
/** Time until which the sweep makes no provider calls. Shared, so it survives a restart. */
const pausedUntilKey = () => environmentKey("cleanup-paused-until");
const ABANDONED_STREAM_GRACE_MS = 6 * 60 * 60 * 1000;
const STOP_CLEANUP_RETRY_MS = 60 * 1000;
const SWEEP_RETRY_MS = 15 * 60 * 1000;
/** How often to look again at an input someone may still be publishing to. */
const LIVE_RECHECK_MS = 60 * 60 * 1000;
/** Retries double up to this. */
const MAX_RETRY_DELAY_MS = 6 * 60 * 60 * 1000;
/** An input that is off with nothing to delete goes to `reclaim` after this many stops. */
const MAX_EMPTY_STOP_ATTEMPTS = 5;
/** Anything else is given up after this many tries, about two days. */
const MAX_CLEANUP_ATTEMPTS = 12;
/**
 * An input takes about four Cloudflare requests. Ten a minute is 200 per five
 * minutes, so three environments cleaning at once use at most about half of the
 * account's 1,200 and leave the rest to people starting streams.
 */
const SWEEP_BATCH_SIZE = 10;
/** Repeated 429s double the pause from one minute to an hour, or longer if Cloudflare says so. */
const RATE_LIMIT_BASE_PAUSE_MS = 60 * 1000;
const RATE_LIMIT_MAX_BACKOFF_MS = 60 * 60 * 1000;

type CleanupAction = "reclaim" | "stop";

function cleanupQueueMember(action: CleanupAction, streamId: string): string {
  return `${action}:${streamId}`;
}

function parseCleanupQueueMember(member: string): {
  action: CleanupAction;
  streamId: string;
} {
  if (member.startsWith("stop:")) {
    return { action: "stop", streamId: member.slice("stop:".length) };
  }
  return { action: "reclaim", streamId: member.slice("reclaim:".length) };
}

/** Forget a stream whose input is gone. */
async function removeFromCleanupQueue(streamId: string): Promise<void> {
  const redis = getRedis();
  const members = [cleanupQueueMember("reclaim", streamId), cleanupQueueMember("stop", streamId)];
  await redis.zrem(cleanupQueueKey(), ...members);
  await redis.hdel(attemptsKey(), ...members);
}

/**
 * Schedule the next try for an input that was not finished, waiting longer each
 * time, or give up on it. An empty stop is not a failure: the input is already
 * off, and its `reclaim` entry deletes it once the grace period has passed.
 */
async function retryLater(
  action: CleanupAction,
  streamId: string,
  outcome: "unfinished" | "failed",
): Promise<void> {
  const redis = getRedis();
  const member = cleanupQueueMember(action, streamId);
  const attempts = await redis.hincrby(attemptsKey(), member, 1);
  const handToReclaim =
    action === "stop" && outcome === "unfinished" && attempts >= MAX_EMPTY_STOP_ATTEMPTS;
  if (handToReclaim || attempts >= MAX_CLEANUP_ATTEMPTS) {
    await redis.zrem(cleanupQueueKey(), member);
    await redis.hdel(attemptsKey(), member);
    if (!handToReclaim) logger.error({ streamId, action, attempts }, "stream cleanup gave up");
    return;
  }
  const base = action === "stop" ? STOP_CLEANUP_RETRY_MS : SWEEP_RETRY_MS;
  const delay = Math.min(base * 2 ** attempts, MAX_RETRY_DELAY_MS);
  await redis.zadd(cleanupQueueKey(), "XX", Date.now() + delay, member);
}

/**
 * Run a provider call made for a person. It never waits for cleanup, and if it
 * meets the rate limit, cleanup stands aside so the next one gets through.
 */
async function callForUser<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    await pauseIfRateLimited(err);
    throw err;
  }
}

export async function provisionStream(
  mentraUserId: string,
  opts: StreamOptions,
): Promise<ManagedStream> {
  const p = getStreamProvider();
  const stream = await callForUser(() => p.provision(mentraUserId, opts));
  try {
    await getRedis().zadd(
      cleanupQueueKey(),
      Date.now() + ABANDONED_STREAM_GRACE_MS,
      cleanupQueueMember("reclaim", stream.streamId),
    );
  } catch (err) {
    // Do not hand out an input that recovery cannot find. This input has never
    // been published to, so reclaiming an empty input is safe.
    await p.reclaim?.(stream.streamId).catch(() => undefined);
    throw err;
  }
  return stream;
}

export async function streamStatus(streamId: string): Promise<StreamStatusResult> {
  const status = await callForUser(() => getStreamProvider().status(streamId));
  // Status is polled throughout an active managed stream. Treat each successful
  // observation as activity so a long-running stream never becomes sweepable
  // merely because its original provision time is old. XX prevents a status
  // response that finishes after completed teardown from recreating the entry.
  await getRedis()
    .zadd(
      cleanupQueueKey(),
      "XX",
      Date.now() + ABANDONED_STREAM_GRACE_MS,
      cleanupQueueMember("reclaim", streamId),
    )
    .catch((err) => logger.warn({ err, streamId }, "stream activity refresh failed"));
  return status;
}

export async function stopStream(streamId: string): Promise<void> {
  // A stream keeps its reclaim entry from provisioning until its input is gone.
  // Without one it is already cleaned up, or not this environment's to touch.
  const redis = getRedis();
  if ((await redis.zscore(cleanupQueueKey(), cleanupQueueMember("reclaim", streamId))) === null) {
    logger.warn({ streamId }, "stop ignored for a stream this environment does not hold");
    return;
  }

  // Persist the finalization retry before touching Cloudflare. It is separate
  // from the inactivity deadline, so an in-flight status poll cannot postpone
  // an explicit stop and an empty recording list remains protected until a
  // later stop retry observes the finalized recording. Reclaim accepts an empty
  // list, so its grace period restarts here, however long the stream ran.
  const now = Date.now();
  await redis.zadd(
    cleanupQueueKey(),
    now + STOP_CLEANUP_RETRY_MS,
    cleanupQueueMember("stop", streamId),
    now + ABANDONED_STREAM_GRACE_MS,
    cleanupQueueMember("reclaim", streamId),
  );

  const result = await callForUser(() => getStreamProvider().stop(streamId));
  if (result.input !== "retained") await removeFromCleanupQueue(streamId);
}

// === Recording sweep loop ===

/** How often to process the durable cleanup queue. */
const SWEEP_INTERVAL_MS = STOP_CLEANUP_RETRY_MS;

let sweepTimer: ReturnType<typeof setTimeout> | null = null;
let sweepLoopStarted = false;
let rateLimitedUntil = 0;
let rateLimitStreak = 0;

/**
 * On a 429, hold every Cloudflare call the sweep makes until the limit clears.
 * Only the sweep reads this pause: starting a stream never checks it.
 */
async function pauseIfRateLimited(err: unknown): Promise<boolean> {
  if (!(err instanceof StreamRateLimitError)) return false;
  const now = Date.now();
  // Requests already in flight fail together; count them as one refusal.
  if (now >= rateLimitedUntil) rateLimitStreak += 1;
  const backoff = Math.min(
    RATE_LIMIT_BASE_PAUSE_MS * 2 ** (rateLimitStreak - 1),
    RATE_LIMIT_MAX_BACKOFF_MS,
  );
  rateLimitedUntil = Math.max(rateLimitedUntil, now + Math.max(err.retryAfterMs, backoff));
  const pauseMs = rateLimitedUntil - now;
  logger.warn({ pauseMs }, "stream sweep paused by Cloudflare rate limit");
  // Best effort: without it, this pod still keeps the pause in memory. Not
  // awaited, so a slow Redis cannot delay the answer to a person.
  void getRedis()
    .set(pausedUntilKey(), String(rateLimitedUntil), "PX", pauseMs)
    .catch((e) => logger.warn({ err: e }, "stream sweep pause was not shared"));
  return true;
}

export async function sweepStreamsOnce(): Promise<{ recordings: number; inputs: number }> {
  const p = getStreamProvider();
  const redis = getRedis();
  const now = Date.now();
  if (now < rateLimitedUntil) return { recordings: 0, inputs: 0 };
  if (now < Number(await redis.get(pausedUntilKey()))) return { recordings: 0, inputs: 0 };

  const claimed = await redis.zrangebyscore(
    cleanupQueueKey(),
    "-inf",
    now,
    "LIMIT",
    0,
    SWEEP_BATCH_SIZE,
  );
  if (claimed.length > 0) {
    // Move the batch forward before touching Cloudflare. Concurrent pods may
    // very occasionally select the same batch, but provider operations are
    // idempotent and this avoids losing work if a pod exits mid-cleanup.
    const pipeline = redis.pipeline();
    for (const member of claimed) {
      const { action } = parseCleanupQueueMember(member);
      const retryMs = action === "stop" ? STOP_CLEANUP_RETRY_MS : SWEEP_RETRY_MS;
      pipeline.zadd(cleanupQueueKey(), now + retryMs, member);
    }
    await pipeline.exec();
  }

  let recordings = 0;
  let inputs = 0;
  let limited = false;
  for (const member of claimed) {
    const { action, streamId } = parseCleanupQueueMember(member);
    try {
      if (action === "reclaim" && !p.reclaim) continue;
      const result = action === "stop" ? await p.stop(streamId) : await p.reclaim!(streamId);
      recordings += result.recordings;
      if (result.input === "deleted" || result.input === "missing") {
        await removeFromCleanupQueue(streamId);
        if (result.input === "deleted") inputs += 1;
      } else if (result.live) {
        await redis.zadd(cleanupQueueKey(), "XX", Date.now() + LIVE_RECHECK_MS, member);
      } else {
        await retryLater(action, streamId, "unfinished");
      }
    } catch (err) {
      // The rest of the batch keeps its claimed retry time.
      if (await pauseIfRateLimited(err)) {
        limited = true;
        break;
      }
      await retryLater(action, streamId, "failed").catch(() => undefined);
      logger.warn({ err, streamId }, "stream cleanup retained input for retry");
    }
  }
  if (claimed.length > 0 && !limited) rateLimitStreak = 0;
  return { recordings, inputs };
}

/**
 * Start the background sweep that reclaims abandoned live inputs and their
 * recordings.
 *
 * `stop()` handles the tidy case, but it only runs when a client explicitly
 * ends a stream; anything that ends by disconnect leaks. Recordings cannot be
 * disabled (HLS playback needs `mode: automatic`), and Cloudflare's built-in
 * `deleteRecordingAfterDays` has a 30-day minimum, so without this the account
 * fills and Cloudflare starts rejecting broadcasts at publish -- which reaches
 * the user as an unexplained network failure.
 *
 * Call once at startup. Idempotent, so a second call cannot create a duplicate
 * timer. Every pod running this is fine: deletes are idempotent and a 404
 * counts as success.
 */
export function startStreamSweepLoop(): void {
  if (sweepLoopStarted) return;
  sweepLoopStarted = true;

  const run = async () => {
    try {
      const { recordings, inputs } = await sweepStreamsOnce();
      if (recordings || inputs) {
        logger.info({ recordings, inputs }, "stream sweep reclaimed abandoned inputs");
      }
    } catch (err) {
      // A provider that is not configured, or a Cloudflare blip. Next tick retries.
      logger.warn({ err }, "stream sweep failed");
    } finally {
      // Schedule only after this run settles so slow account cleanup can never
      // overlap itself and multiply Cloudflare API traffic.
      if (sweepLoopStarted) sweepTimer = setTimeout(run, SWEEP_INTERVAL_MS);
    }
  };

  void run();
}

/** Test/shutdown hook: stop the sweep loop. */
export function stopStreamSweepLoop(): void {
  sweepLoopStarted = false;
  rateLimitedUntil = 0;
  rateLimitStreak = 0;
  if (!sweepTimer) return;
  clearTimeout(sweepTimer);
  sweepTimer = null;
}
