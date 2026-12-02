import {onWifiDirectJoinFailure, type WifiDirectJoinFailure} from "@mentra/bluetooth-sdk/glasses-wifi"

const LOG_TAG = "WifiDirectJoinReport"

/** Join failures already filed: a feature that fails with one of them files nothing more. */
const reported = new WeakSet<object>()
let stop: (() => void) | null = null

/**
 * One automatic report per failed Wi-Fi Direct join, for every feature that holds the link (OTA,
 * photos, gallery sync, streaming). The glasses upload their log with it, which carries their
 * network state and Wi-Fi Direct lines.
 */
export async function reportWifiDirectJoinFailure({error, consumers}: WifiDirectJoinFailure): Promise<void> {
  // Marked first, synchronously: the holder's own failure handling runs right after this.
  reported.add(error)
  // The phone's join names its reason in the message (`Scoped network request failed: wifi_direct_join_timeout`).
  const reason = /wifi_direct_\w+/.exec(error.message)?.[0] ?? error.code ?? "join_failed"
  try {
    const {submitAutomaticReport} = require("../facades/reports") as typeof import("../facades/reports")
    const result = await submitAutomaticReport({
      kind: "automatic",
      trigger: {type: "automatic", source: "glasses_wifi_direct", reason},
      report: {
        expectedBehavior: "The phone joins the glasses' Wi-Fi Direct group and gets an address.",
        actualBehavior: `The Wi-Fi Direct join failed (${reason}) for ${consumers.join(", ") || "no holder"}: ${
          error.message
        }`,
        systemPriority: "high",
      },
      context: {wifiDirectJoin: {code: error.code ?? null, message: error.message, consumers}},
      throttleKey: `wifi_direct_join:${reason}`,
    })
    if (result.status === "submitted") console.log(`[${LOG_TAG}] Report filed:`, result.reportId)
    else if (result.status === "failed") console.warn(`[${LOG_TAG}] submission failed:`, result.error)
  } catch (cause) {
    console.warn(`[${LOG_TAG}] submission failed`, cause instanceof Error ? cause.name : "unknown")
  }
}

/** Whether `error`, or an error it wraps, is a Wi-Fi Direct join failure already reported. */
export function isReportedWifiDirectJoinFailure(error: unknown): boolean {
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 5; depth++) {
    if (reported.has(current)) return true
    current = (current as {cause?: unknown}).cause
  }
  return false
}

export function startWifiDirectJoinReportService(): void {
  stop ??= onWifiDirectJoinFailure((failure) => void reportWifiDirectJoinFailure(failure))
}

export function stopWifiDirectJoinReportService(): void {
  stop?.()
  stop = null
}
