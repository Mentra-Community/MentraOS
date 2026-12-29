/**
 * @fileoverview Limits for speech requests: how long one text may be, and how
 * many characters a caller may have spoken per day (UTC).
 *
 * A signed-in caller is counted per user, everyone else per network address.
 * The count lives in Redis, so every Runtime copy adds to the same number. A
 * profile without Redis, or a Redis that does not answer, counts in this
 * process instead: speech keeps working, and each copy then allows the limit
 * for itself.
 *
 * Released apps fetch the audio without a sign-in, but first send a signed-in
 * readiness check (HEAD) from the same phone. Remembering that check for a
 * short while tells their requests apart from ones that never signed in.
 */
import { createHash } from "node:crypto";
import { createLogger } from "@mentra/cloud-shared";
import { getRedis } from "../../clients/redis.client";

const logger = createLogger("tts").child({ service: "speech-limits" });

/** How the caller of a speech request is known. */
export type SpeechCaller =
  | { kind: "signed-in"; userId: string }
  /** No sign-in on this request, but a signed-in readiness check came from the same address just before. */
  | { kind: "checked"; address: string }
  | { kind: "unknown"; address: string };

/**
 * `TTS_SIGN_IN`: which callers may have text spoken.
 *  - `optional` (default): everyone, within the limits.
 *  - `checked`: a sign-in, or a signed-in readiness check just before.
 *  - `required`: a sign-in on the request itself.
 */
export type SpeechSignIn = "optional" | "checked" | "required";

/** Released apps reuse one readiness check for 30 seconds; the rest is room for slow networks. */
const CHECK_TTL_SEC = 120;
const DAY_MS = 86_400_000;
/** Speech never waits longer than this for Redis. */
const REDIS_WAIT_MS = 1_000;

function wholeNumber(raw: string | undefined, fallback: number): number {
  const value = raw?.trim();
  return value && /^\d+$/.test(value) ? Number(value) : fallback;
}

/**
 * Read on every request. 0 turns a limit off. Behind another proxy, such as a
 * customer's own, everyone without a sign-in can share that proxy's address:
 * raise `TTS_DAILY_CHARS_PER_ADDRESS` there, or set it to 0.
 */
export function speechSettings() {
  const signIn = process.env.TTS_SIGN_IN?.trim();
  return {
    maxTextChars: wholeNumber(process.env.TTS_MAX_TEXT_CHARS, 3_000),
    dailyCharsPerUser: wholeNumber(process.env.TTS_DAILY_CHARS_PER_USER, 30_000),
    dailyCharsPerAddress: wholeNumber(process.env.TTS_DAILY_CHARS_PER_ADDRESS, 30_000),
    signIn: (signIn === "checked" || signIn === "required" ? signIn : "optional") as SpeechSignIn,
  };
}

/**
 * The caller's address: the last `x-forwarded-for` entry, which our own ingress
 * writes. Anything a client puts in the header itself comes before it.
 */
export function speechCallerAddress(forwardedFor: string | undefined): string {
  return forwardedFor?.split(",").at(-1)?.trim().slice(0, 64) || "unknown";
}

/** Addresses are only ever compared, so Redis holds a hash of them. */
function addressId(address: string): string {
  return createHash("sha256").update(address).digest("hex").slice(0, 32);
}

const checkKey = (address: string) => `tts:checked:${addressId(address)}`;

function budget(caller: SpeechCaller): { key: string; limit: number } {
  const day = new Date().toISOString().slice(0, 10);
  const { dailyCharsPerUser, dailyCharsPerAddress } = speechSettings();
  return caller.kind === "signed-in"
    ? { key: `tts:chars:${day}:user:${caller.userId}`, limit: dailyCharsPerUser }
    : { key: `tts:chars:${day}:address:${addressId(caller.address)}`, limit: dailyCharsPerAddress };
}

// Used only without Redis. Entries end with their day or check.
const local = new Map<string, { value: number; endsAt: number }>();

function localValue(key: string): number {
  const entry = local.get(key);
  return entry && entry.endsAt > Date.now() ? entry.value : 0;
}

function setLocal(key: string, value: number, endsAt: number): void {
  const now = Date.now();
  if (local.size >= 1_000) for (const [k, entry] of local) if (entry.endsAt <= now) local.delete(k);
  local.set(key, { value, endsAt });
}

/** Test-only. */
export function resetLocalSpeechCounts(): void {
  local.clear();
}

async function withRedis<T>(run: (redis: ReturnType<typeof getRedis>) => Promise<T>, fallback: () => T): Promise<T> {
  let redis: ReturnType<typeof getRedis>;
  try {
    redis = getRedis();
  } catch {
    return fallback(); // This profile runs without Redis.
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const tooLate = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("no answer in time")), REDIS_WAIT_MS);
    });
    return await Promise.race([run(redis), tooLate]);
  } catch (error) {
    logger.warn({ errorName: (error as Error)?.name }, "speech count kept in this process: Redis did not answer");
    return fallback();
  } finally {
    clearTimeout(timer);
  }
}

/** Seconds until the daily counts start again. */
export function secondsUntilNextDay(now = Date.now()): number {
  return Math.ceil((DAY_MS - (now % DAY_MS)) / 1000);
}

/** Take `chars` from the caller's day. False, taking nothing, when they don't fit. */
export async function spendSpeechChars(caller: SpeechCaller, chars: number): Promise<boolean> {
  const { key, limit } = budget(caller);
  if (limit === 0) return true;
  return withRedis(
    async (redis) => {
      const used = await redis.incrby(key, chars);
      if (used === chars) await redis.expire(key, 2 * 86_400);
      if (used <= limit) return true;
      await redis.decrby(key, chars);
      return false;
    },
    () => {
      const used = localValue(key);
      if (used + chars > limit) return false;
      setLocal(key, used + chars, Date.now() + secondsUntilNextDay() * 1000);
      return true;
    },
  );
}

/** Whether `chars` would still fit, without taking them. */
export async function fitsSpeechChars(caller: SpeechCaller, chars: number): Promise<boolean> {
  const { key, limit } = budget(caller);
  if (limit === 0) return true;
  const used = await withRedis(async (redis) => Number((await redis.get(key)) ?? 0), () => localValue(key));
  return used + chars <= limit;
}

/** Remember a signed-in readiness check from this address. */
export async function noteSignedInCheck(address: string): Promise<void> {
  const key = checkKey(address);
  await withRedis(
    async (redis) => void (await redis.set(key, "1", "EX", CHECK_TTL_SEC)),
    () => setLocal(key, 1, Date.now() + CHECK_TTL_SEC * 1000),
  );
}

export async function hasSignedInCheck(address: string): Promise<boolean> {
  const key = checkKey(address);
  return withRedis(async (redis) => (await redis.exists(key)) === 1, () => localValue(key) === 1);
}
