import BluetoothSdk from "@mentra/bluetooth-sdk/internal"

/**
 * Phone-side voice activity (Silero, native): the one owner of the native
 * detector. Features ask for it by name (`setDemand`): miniapps subscribed to
 * `vad`, and the cloud uplink's speech gate. It runs while any feature asks and
 * is released, model and all, when none does. Native uses its default silence
 * gap; each transition carries `silentForMs` so a miniapp applies its own
 * end-of-turn rule. Miniapps receive the transitions through
 * DeviceEventRouter; features in the engine read `speaking` and `status` here.
 */
export type SpeechActivityStatus = "off" | "starting" | "on" | "failed"

export type SpeechActivityDemand = "miniapps" | "cloud-uplink"

export class SpeechActivityService {
  private readonly demands = new Set<SpeechActivityDemand>()
  private enabled = false
  private chain: Promise<void> = Promise.resolve()
  private currentStatus: SpeechActivityStatus = "off"
  private speakingNow = false
  private readonly listeners = new Set<() => void>()
  private nativeSub: {remove: () => void} | null = null

  /** "on" once native confirmed it runs; "failed" when it couldn't start (no model, or no detector on this platform). */
  get status(): SpeechActivityStatus {
    return this.currentStatus
  }

  /** The detector's latest verdict; false while it isn't running. */
  get speaking(): boolean {
    return this.speakingNow
  }

  setDemand(demand: SpeechActivityDemand, on: boolean): void {
    if (on) this.demands.add(demand)
    else this.demands.delete(demand)
    this.apply(this.demands.size > 0)
  }

  /** Called on every status change and speech transition. Returns an unsubscribe fn. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private apply(enabled: boolean): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    // Native starts every run silent; transitions that arrive while it starts count.
    this.speakingNow = false
    if (enabled) this.listen()
    else {
      this.nativeSub?.remove()
      this.nativeSub = null
    }
    this.setStatus(enabled ? "starting" : "off")
    this.chain = this.chain
      .catch(() => undefined)
      .then(async () => {
        // A newer toggle supersedes this one.
        if (this.enabled !== enabled) return
        try {
          await BluetoothSdk.setSpeechActivityDetection(enabled)
          if (this.enabled === enabled && enabled) this.setStatus("on")
        } catch (error) {
          console.warn(`SPEECH_ACTIVITY: could not turn ${enabled ? "on" : "off"} voice detection`, error)
          if (this.enabled === enabled && enabled) this.setStatus("failed")
        }
      })
  }

  private listen(): void {
    if (this.nativeSub) return
    this.nativeSub = BluetoothSdk.addListener("speech_activity", (event) => {
      if (!this.enabled || this.speakingNow === event.speaking) return
      this.speakingNow = event.speaking
      this.notify()
    })
  }

  private setStatus(status: SpeechActivityStatus): void {
    if (this.currentStatus === status) return
    this.currentStatus = status
    this.notify()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        console.warn("SPEECH_ACTIVITY: listener failed", error)
      }
    }
  }
}

export const speechActivityService = new SpeechActivityService()
