/**
 * PhotoWifiPrompt — asks the person to turn the phone's Wi-Fi on before glasses photos fall back to
 * Bluetooth.
 *
 * Full photos come over the glasses fast link (Wi-Fi Direct or the glasses' hotspot) in under a
 * second, or over Bluetooth in about 18 s for the same photo. With the phone's Wi-Fi off the fast
 * link cannot come up, and photos used to fall back to Bluetooth without a word. A miniapp's camera
 * session (`camera.open`, as Realtime holds while a conversation is live) now asks here first:
 *
 * - Wi-Fi on, or a state the phone can't read (iOS): nothing to ask; unknown is never prompted.
 * - Off: the host's Wi-Fi sheet ("Turn on Wi-Fi for fast photos from your glasses", with a button
 *   that opens Android's Wi-Fi panel, and "Not now"). The host re-checks the radio when the panel
 *   closes, and offers again while it is still off.
 * - Declined or still off: Wi-Fi is read once more (it may have come on from the quick settings),
 *   then the decline is remembered for the miniapp until it closes, so it is not asked again.
 * - Asks from several sessions at once share one sheet.
 */

/** The host's Wi-Fi sheet: resolves after the person answered and the radio was re-read. */
export type PhoneWifiEnableRequest = (
  reason?: string,
  options?: {purpose?: "glasses-photos"},
) => Promise<{enabled: boolean | null; cancelled: boolean}>

export interface PhotoWifiPromptDeps {
  /** The phone's Wi-Fi radio: on, off, or null when the platform can't read it. */
  isWifiEnabled?: () => Promise<boolean | null>
  /** Absent on hosts without the sheet: photos then fall back to Bluetooth unasked, as before. */
  requestWifiEnable?: PhoneWifiEnableRequest
}

/** What happened the last time a miniapp's photos needed the phone's Wi-Fi. */
export type PhotoWifiAnswer = "enabled" | "declined" | "unavailable"

export class PhotoWifiPrompt {
  private readonly declined = new Set<string>()
  private asking: Promise<PhotoWifiAnswer> | null = null
  private readonly listeners = new Set<(packageName: string, answer: PhotoWifiAnswer) => void>()

  constructor(private readonly deps: () => PhotoWifiPromptDeps) {}

  /**
   * Make sure the phone's Wi-Fi is on for [packageName]'s photos: resolves true once it is on,
   * false when photos should go over Bluetooth (declined, still off, unknown, or no sheet).
   */
  async ensureWifi(packageName: string): Promise<boolean> {
    const {isWifiEnabled, requestWifiEnable} = this.deps()
    const enabled = await read(isWifiEnabled)
    if (enabled === true) return true
    // Unknown is not off: the join itself reports what went wrong.
    if (enabled === null || !requestWifiEnable) return false
    if (this.declined.has(packageName)) return false
    const answer = await (this.asking ??= this.ask(requestWifiEnable, isWifiEnabled).finally(() => {
      this.asking = null
    }))
    // "unavailable": the sheet could not be shown (the app in the background). Not a decline: ask again next time.
    if (answer === "declined") this.declined.add(packageName)
    this.listeners.forEach((listener) => listener(packageName, answer))
    return answer === "enabled"
  }

  /** Whether [packageName] said no to Wi-Fi since it started. */
  hasDeclined(packageName: string): boolean {
    return this.declined.has(packageName)
  }

  /** The miniapp closed: its next run is asked again. */
  forget(packageName: string): void {
    this.declined.delete(packageName)
  }

  /** Hear each answer, for the miniapp it was asked for. */
  onAnswer(listener: (packageName: string, answer: PhotoWifiAnswer) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private async ask(
    requestWifiEnable: PhoneWifiEnableRequest,
    isWifiEnabled: PhotoWifiPromptDeps["isWifiEnabled"],
  ): Promise<PhotoWifiAnswer> {
    let result: {enabled: boolean | null; cancelled: boolean}
    try {
      result = await requestWifiEnable(undefined, {purpose: "glasses-photos"})
    } catch (error) {
      console.warn("[PhotoWifiPrompt] The Wi-Fi sheet could not be shown; photos go over Bluetooth", error)
      return "unavailable"
    }
    if (result.enabled === true) return "enabled"
    // "Not now" after turning it on from the quick settings still counts as on.
    if ((await read(isWifiEnabled)) === true) return "enabled"
    return "declined"
  }
}

async function read(isWifiEnabled?: () => Promise<boolean | null>): Promise<boolean | null> {
  if (!isWifiEnabled) return null
  return isWifiEnabled().catch(() => null)
}
