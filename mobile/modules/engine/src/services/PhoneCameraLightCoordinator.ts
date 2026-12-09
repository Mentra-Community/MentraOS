import BluetoothSdk, {holdCameraLight, type CameraLightHold} from "@mentra/bluetooth-sdk/internal"

import {BgTimer} from "../utils/timers"

/** A glasses hold that could not be sent (the glasses away) is tried again this often while anyone wants it. */
export const CAMERA_LIGHT_RETRY_MS = 10_000

type Wait = (ms: number) => Promise<void>

/** Waits keep running while Android has the app in the background, like the warm-up's renewals. */
const bgWait: Wait = (ms) => new Promise<void>((resolve) => BgTimer.setTimeout(resolve, ms))

/**
 * The phone's one owner of the glasses camera-light hold. Miniapps hold the light by ID; the glasses get one hold
 * while any miniapp has one, and none otherwise, so the glasses show the light while it is held or the camera is in
 * use. A hold is what the miniapp wants, kept until it releases it or stops: while the glasses can't get it, it is
 * sent again until they do, and the Bluetooth SDK's hold renews it through reconnects.
 */
export class PhoneCameraLightCoordinator {
  private readonly holds = new Map<string, Set<string>>()
  private glasses: CameraLightHold | null = null
  private queue: Promise<void> = Promise.resolve()
  private retrying = false

  constructor(
    private readonly holdGlasses: () => Promise<CameraLightHold> = () => holdCameraLight(BluetoothSdk as never, bgWait),
    private readonly wait: Wait = bgWait,
  ) {}

  /** `packageName` holds the light as `holdId`. Returns once the glasses got it, or were tried. */
  hold(packageName: string, holdId: string): Promise<void> {
    const ids = this.holds.get(packageName) ?? new Set<string>()
    ids.add(holdId)
    this.holds.set(packageName, ids)
    return this.sync()
  }

  /** `packageName` released `holdId`. An unknown ID releases nothing. */
  release(packageName: string, holdId: string): Promise<void> {
    const ids = this.holds.get(packageName)
    if (!ids?.delete(holdId)) return this.queue
    if (ids.size === 0) this.holds.delete(packageName)
    return this.sync()
  }

  /** `packageName` stopped: its holds end. */
  releaseForApp(packageName: string): Promise<void> {
    if (!this.holds.delete(packageName)) return this.queue
    return this.sync()
  }

  /** Whether any miniapp holds the light, for diagnostics. */
  get held(): boolean {
    return this.holds.size > 0
  }

  private sync(): Promise<void> {
    this.queue = this.queue.then(() => this.apply())
    return this.queue
  }

  private async apply(): Promise<void> {
    if (this.held && !this.glasses) {
      try {
        this.glasses = await this.holdGlasses()
      } catch (error) {
        console.warn("PhoneCameraLight: the glasses didn't get the camera-light hold; trying again", error)
        this.retryLater()
      }
    } else if (!this.held && this.glasses) {
      const glasses = this.glasses
      this.glasses = null
      await glasses.release().catch((error) => {
        // The glasses' lease ends by itself.
        console.warn("PhoneCameraLight: the camera-light release didn't reach the glasses", error)
      })
    }
  }

  private retryLater(): void {
    if (this.retrying) return
    this.retrying = true
    void this.wait(CAMERA_LIGHT_RETRY_MS).then(() => {
      this.retrying = false
      if (this.held && !this.glasses) void this.sync()
    })
  }
}

export const phoneCameraLightCoordinator = new PhoneCameraLightCoordinator()
