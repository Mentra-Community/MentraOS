// gallerySyncClock moved into island; this jest test stays here (CI-gated) and imports by path.
import {CLOCK_SKEW_TOLERANCE_MS, detectClockSkew} from "../../../modules/engine/src/services/gallerySyncClock"

describe("gallerySyncClock", () => {
  const phoneNow = 1_700_000_000_000
  const glassesTime = phoneNow

  describe("detectClockSkew", () => {
    it("detects watermark ahead of glasses server time", () => {
      const lastSyncTime = glassesTime + CLOCK_SKEW_TOLERANCE_MS + 1
      expect(detectClockSkew(phoneNow, glassesTime, lastSyncTime)).toEqual({
        skewed: true,
        reason: "watermark_ahead_of_glasses",
      })
    })

    it("detects wall clock drift between phone and glasses", () => {
      const driftedGlassesTime = phoneNow - CLOCK_SKEW_TOLERANCE_MS - 1
      expect(detectClockSkew(phoneNow, driftedGlassesTime, 0)).toEqual({
        skewed: true,
        reason: "wall_clock_drift",
      })
    })

    it("reports no skew when clocks and watermark align", () => {
      expect(detectClockSkew(phoneNow, glassesTime, glassesTime - 1000)).toEqual({
        skewed: false,
        reason: "",
      })
    })
  })
})
