/**
 * @fileoverview Which user a managed stream belongs to.
 *
 * Redis answers for streams provisioned by this version. The provider also
 * keeps the owner on the stream itself, which covers streams that were already
 * running before the Redis entry existed, or that outlive it.
 */

import { createLogger } from "@mentra/cloud-shared";
import { getRedis } from "../../clients/redis.client";
import { getStreamProvider } from "./stream.service";

const logger = createLogger("audio").child({ service: "stream.owner" });

const OWNER_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Stream ids go into provider URLs, so nothing that could change the path. */
const STREAM_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** No such stream for this user. Says nothing about whether another user has it. */
export class StreamNotFoundError extends Error {
  constructor() {
    super("stream not found");
    this.name = "StreamNotFoundError";
  }
}

function ownerKey(streamId: string): string {
  return `managed-stream:owner:${streamId}`;
}

/**
 * Best effort: without the entry, the provider's own record still answers. Not
 * awaited, so a slow Redis cannot delay the answer to a person.
 */
export function rememberStreamOwner(streamId: string, mentraUserId: string): void {
  void getRedis()
    .set(ownerKey(streamId), mentraUserId, "EX", OWNER_TTL_SECONDS)
    .catch((err) => logger.warn({ err, streamId }, "stream owner not cached"));
}

async function streamOwner(streamId: string): Promise<string | null> {
  try {
    const cached = await getRedis().get(ownerKey(streamId));
    if (cached) return cached;
  } catch (err) {
    logger.warn({ err, streamId }, "stream owner cache unavailable");
  }
  const owner = await getStreamProvider().owner(streamId);
  if (owner) rememberStreamOwner(streamId, owner);
  return owner;
}

/** Throws `StreamNotFoundError` unless the stream is known to belong to this user. */
export async function requireStreamOwner(mentraUserId: string, streamId: string): Promise<void> {
  if (!STREAM_ID.test(streamId)) throw new StreamNotFoundError();
  const owner = await streamOwner(streamId);
  if (owner && owner === mentraUserId) return;
  logger.warn({ mentraUserId, streamId, known: owner !== null }, "stream not found for user");
  throw new StreamNotFoundError();
}
