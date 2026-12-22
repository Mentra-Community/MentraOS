/**
 * @fileoverview Core's rate limits count per clock minute (`rate-limit.service.ts`), so a test that fills one has to
 * make all its calls in the same minute, even when the real one turns over partway.
 */

import {spyOn} from "bun:test"
import * as rateLimits from "../../packages/core/src/services/signin/rate-limit.service"

/** Holds the rate limiter's clock at now, until `restore`. `advance` moves it on, to the next window for example. */
export function holdRateLimitClock(): {advance(ms: number): void; restore(): void} {
  const consume = rateLimits.consumeRateLimit
  let now = Date.now()
  const clock = spyOn(rateLimits, "consumeRateLimit").mockImplementation((key, limit, windowSec) => consume(key, limit, windowSec, now))
  return {
    advance: ms => {
      now += ms
    },
    restore: () => clock.mockRestore(),
  }
}
