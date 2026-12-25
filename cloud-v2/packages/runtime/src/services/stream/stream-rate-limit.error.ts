/** Cloudflare's API limit is counted over five minutes, across the account. */
const DEFAULT_RETRY_MS = 5 * 60 * 1000;
/** Guards against a garbled header, not a policy: a real wait is minutes. */
const MAX_RETRY_MS = 24 * 60 * 60 * 1000;

/** The provider refused a request with a 429. Retrying before `retryAfterMs` only extends it. */
export class StreamRateLimitError extends Error {
  readonly retryAfterMs: number;

  /** @param retryAfter the response's Retry-After header: seconds or an HTTP date. */
  constructor(retryAfter: string | null) {
    super("stream provider rate limit reached");
    this.name = "StreamRateLimitError";
    const seconds = Number(retryAfter);
    const ms = seconds > 0 ? seconds * 1000 : Date.parse(retryAfter ?? "") - Date.now();
    this.retryAfterMs = ms > 0 ? Math.min(ms, MAX_RETRY_MS) : DEFAULT_RETRY_MS;
  }
}
