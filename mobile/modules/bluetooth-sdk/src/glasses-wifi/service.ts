// The native glasses Wi-Fi service's bridge; this file is its one JavaScript caller.
import {Platform} from "react-native"

// eslint-disable-next-line no-restricted-imports
import MentraLocalNetwork, {
  type NativeGlassesWifiBinding,
  type NativeGlassesWifiHoldResult,
} from "../_private/MentraLocalNetworkModule"
import * as native from "./native"

/**
 * The glasses Wi-Fi service, for JavaScript: a thin wrapper over the native SDK's service
 * (`GlassesWifi` in Kotlin and Swift), the one owner of the phone-to-glasses Wi-Fi link.
 *
 * Photo fetches, gallery sync, hotspot OTA, Mentra Call, the managed relay and every fast link
 * hold the link here and use the binding it gives them. The native service brings it up for the
 * first holder (Wi-Fi Direct on Android with glasses that advertise it, else the glasses'
 * hotspot), shares it, keeps it [RELEASE_LINGER_MS] after the last release, and restores it after
 * a loss: holders hear `lost`, then `restored` with the new binding, or `ended` when the glasses
 * do not come back within [RESTORE_DEADLINE_MS]. Bluetooth dropping alone is no loss.
 */

export type GlassesWifiBinding = {
  ssid: string
  password: string
  /** The glasses' address on the link. */
  gateway: string
  /** The phone's address on the link, when the native join reports it. */
  phoneIpv4?: string
  frequency?: number
}

export type GlassesWifiEvent =
  | {type: "lost"; reason: string; /** When the link ends unless the glasses are back. */ deadlineAt: number}
  | {type: "restored"; binding: GlassesWifiBinding}
  | {type: "ended"; reason: string}

export type GlassesWifiHoldOptions = {
  /** Who holds it, for logs. */
  consumer: string
  /** "incoming-server" when the glasses connect to the phone (OTA, video); it adds the VPN check. */
  purpose?: native.JoinPurpose
  /** Aborting it while the link comes up gives the hold back. */
  signal?: AbortSignal
  /** Runs once the glasses report the network and before the first join, e.g. an explanation. */
  beforeJoin?: (ssid: string) => Promise<void>
  /** iOS: the join waited a few seconds for Local Network access, which may have been denied. */
  onPermissionRequired?: (systemAnswer: string) => void
  /** Narration for a consumer that shows its steps. */
  report?: (line: string) => void
  /**
   * Wi-Fi Direct or nothing: never bring up or join the glasses' hotspot for this holder. Glasses
   * that don't advertise Wi-Fi Direct fail the hold with `WIFI_DIRECT_UNAVAILABLE`, so the caller
   * stays on Bluetooth. Honoured while every holder asks for it.
   */
  wifiDirectOnly?: boolean
}

export interface GlassesWifiHold {
  /** The link as it is now; after `lost`, the last one until `restored`. */
  readonly binding: GlassesWifiBinding
  onChange(listener: (event: GlassesWifiEvent) => void): () => void
  /** The binding once the link is up: now, or when it is restored. Rejects when it ends or on abort. */
  ready(signal?: AbortSignal): Promise<GlassesWifiBinding>
  /** Idempotent. The link goes down [RELEASE_LINGER_MS] after nobody holds it, unless someone holds it again. */
  release(): Promise<void>
}

/** Bringing the link up failed: the glasses did not enable it, or the phone did not join it. */
export class GlassesWifiError extends Error {
  /** The native join's code, e.g. `SOFTAP_UNAVAILABLE`, when it has one. */
  readonly code?: string
  constructor(
    readonly stage: "enable" | "join",
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = "GlassesWifiError"
    const code = (cause as {code?: unknown} | null)?.code
    if (typeof code === "string") this.code = code
  }
}

/** A Wi-Fi Direct join that failed while someone held the link, whichever feature it was for. */
export type WifiDirectJoinFailure = {error: GlassesWifiError; consumers: string[]}

/** How long holders wait for glasses that restarted or left before the link ends (the native service's). */
export const RESTORE_DEADLINE_MS = 3 * 60_000
/** How long a bring-up that took the phone's internet waits for the OS to bring it back (the native service's). */
export const PHONE_INTERNET_SETTLE_MS = 30_000

const bridge = () => {
  if (!MentraLocalNetwork) throw new Error("The glasses Wi-Fi link is not available in this native build")
  return MentraLocalNetwork
}

const toBinding = (binding: NativeGlassesWifiBinding): GlassesWifiBinding => ({
  ssid: binding.ssid,
  password: binding.password,
  gateway: binding.gateway,
  ...(binding.phoneIpv4 ? {phoneIpv4: binding.phoneIpv4} : {}),
  ...(binding.frequency !== undefined && binding.frequency !== null ? {frequency: binding.frequency} : {}),
})

let nextHold = 0
const holdId = () => `hold_${Date.now()}_${++nextHold}`

type Live = {
  listeners: Set<(event: GlassesWifiEvent) => void>
  options: GlassesWifiHoldOptions
  /** The error `beforeJoin` threw, rethrown as it was. */
  beforeJoinError?: unknown
}

const live = new Map<string, Live>()
let subscribed = false

/** One set of bridge listeners for every hold, routed by hold id. */
function subscribe(): void {
  if (subscribed || !MentraLocalNetwork) return
  subscribed = true
  const module = MentraLocalNetwork
  module.addListener("glassesWifiHoldEvent", (event) => {
    const hold = live.get(event.holdId)
    if (!hold) return
    const change: GlassesWifiEvent =
      event.type === "lost"
        ? {type: "lost", reason: event.reason, deadlineAt: event.deadlineAt}
        : event.type === "restored"
          ? {type: "restored", binding: toBinding(event.binding)}
          : {type: "ended", reason: event.reason}
    for (const listener of [...hold.listeners]) {
      try {
        listener(change)
      } catch (error) {
        console.warn("[GlassesWifi] A hold listener failed", error)
      }
    }
  })
  module.addListener("glassesWifiBeforeJoin", ({holdId: id, ssid}) => {
    const hold = live.get(id)
    const step = hold?.options.beforeJoin
    const done = (error: unknown) => {
      if (hold && error !== undefined) hold.beforeJoinError = error
      const text = error === undefined ? null : error instanceof Error ? error.message : String(error)
      void module.glassesWifiBeforeJoinDone(id, text).catch(() => undefined)
    }
    if (!step) return done(undefined)
    step(ssid).then(
      () => done(undefined),
      (error: unknown) => done(error ?? new Error("beforeJoin failed")),
    )
  })
  module.addListener("glassesWifiPermissionRequired", ({holdId: id, systemAnswer}) => {
    live.get(id)?.options.onPermissionRequired?.(systemAnswer ?? "unknown")
  })
  module.addListener("glassesWifiReport", ({holdId: id, line}) => {
    live.get(id)?.options.report?.(line)
  })
}

/**
 * Android: ask for the permission every join needs, the one [holdGlassesWifi] asks for itself, so a
 * consumer can ask before slow work it would otherwise waste. Resolves to whether it's granted; true on iOS.
 */
export function ensureGlassesWifiPermission(): Promise<boolean> {
  return native.ensureWifiPermission()
}

/** Which permission [ensureGlassesWifiPermission] asks for, so a refusal can name it: none on iOS. */
export function glassesWifiPermissionKind(): "nearby_devices" | "location" | null {
  return native.wifiPermissionKind()
}

const cancelled = () => new Error("Glasses Wi-Fi hold cancelled")

function failure(result: Extract<NativeGlassesWifiHoldResult, {ok: false}>, hold: Live): unknown {
  if (result.cancelled) return cancelled()
  if (hold.beforeJoinError !== undefined) return hold.beforeJoinError
  const cause = Object.assign(new Error(result.message), result.code ? {code: result.code} : {})
  return result.stage ? new GlassesWifiError(result.stage, cause) : cause
}

/** A hold the native service granted, as the hold callers use. */
function granted(id: string, hold: Live, first: GlassesWifiBinding): GlassesWifiHold {
  let current = first
  let ended: string | null = null
  let up = true
  hold.listeners.add((event) => {
    if (event.type === "lost") up = false
    else if (event.type === "restored") {
      up = true
      current = event.binding
    } else ended = event.reason
  })
  let released: Promise<void> | null = null
  return {
    get binding() {
      return current
    },
    onChange(listener) {
      hold.listeners.add(listener)
      return () => hold.listeners.delete(listener)
    },
    ready(signal) {
      if (up) return Promise.resolve(current)
      if (ended) return Promise.reject(new Error(ended))
      return new Promise((resolve, reject) => {
        const done = () => {
          hold.listeners.delete(listener)
          signal?.removeEventListener("abort", onAbort)
        }
        const listener = (event: GlassesWifiEvent) => {
          if (event.type === "lost") return
          done()
          if (event.type === "restored") resolve(event.binding)
          else reject(new Error(event.reason))
        }
        const onAbort = () => {
          done()
          reject(new Error("Glasses Wi-Fi wait cancelled"))
        }
        hold.listeners.add(listener)
        signal?.addEventListener("abort", onAbort, {once: true})
      })
    },
    release() {
      released ??= (async () => {
        try {
          await bridge().glassesWifiRelease(id)
        } finally {
          live.delete(id)
        }
      })()
      return released
    },
  }
}

/** Hold the glasses Wi-Fi link, bringing it up if nobody holds it yet. */
export async function holdGlassesWifi(options: GlassesWifiHoldOptions): Promise<GlassesWifiHold> {
  const module = bridge()
  subscribe()
  if (options.signal?.aborted) throw cancelled()
  // Asked here, in JavaScript, since only the app can show the prompt: without it the native
  // service refuses to bring the link up rather than fall back to the hotspot.
  if (!module.glassesWifiLink()) await native.ensureWifiPermission()
  if (options.signal?.aborted) throw cancelled()
  // iOS only ever joins the glasses' hotspot: a Wi-Fi Direct only hold can't bring the link up there.
  if (options.wifiDirectOnly && Platform.OS !== "android" && !module.glassesWifiLink()) {
    console.log("[GlassesWifi] no Wi-Fi Direct on this phone; staying on Bluetooth")
    throw new GlassesWifiError(
      "join",
      Object.assign(new Error("The glasses did not advertise Wi-Fi Direct; the hotspot was not asked for"), {
        code: "WIFI_DIRECT_UNAVAILABLE",
      }),
    )
  }
  const id = holdId()
  const hold: Live = {listeners: new Set(), options}
  live.set(id, hold)
  // A cancelled hold settles at once; giving it back stops the bring-up when nobody else wants the link.
  let abort = () => {}
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(cancelled())
  })
  aborted.catch(() => undefined)
  options.signal?.addEventListener("abort", abort, {once: true})
  const giveBack = () => {
    live.delete(id)
    void module.glassesWifiRelease(id).catch((cause) => console.warn("[GlassesWifi] Giving back a hold failed", cause))
  }
  let result: NativeGlassesWifiHoldResult
  try {
    result = await Promise.race([
      Platform.OS === "android"
        ? module.glassesWifiHold(
            id,
            options.consumer,
            options.purpose ?? "outgoing-client",
            !!options.beforeJoin,
            options.wifiDirectOnly === true,
          )
        : module.glassesWifiHold(id, options.consumer, options.purpose ?? "outgoing-client", !!options.beforeJoin),
      aborted,
    ])
  } catch (error) {
    giveBack()
    throw error
  } finally {
    options.signal?.removeEventListener("abort", abort)
  }
  if (!result.ok) {
    live.delete(id)
    throw failure(result, hold)
  }
  console.log(`[GlassesWifi] ${options.consumer} holds the link`)
  return granted(id, hold, toBinding(result.binding))
}

/**
 * Hold the link only if it is up now (someone else brought it up): for a use that is just as well
 * served over Bluetooth, like a file fetch, and must not bring the link up itself. Null when it
 * is down, coming up or going down.
 */
export async function holdGlassesWifiIfUp(consumer: string): Promise<GlassesWifiHold | null> {
  if (!MentraLocalNetwork) return null
  subscribe()
  const id = holdId()
  const hold: Live = {listeners: new Set(), options: {consumer}}
  live.set(id, hold)
  const result = await MentraLocalNetwork.glassesWifiHoldIfUp(id, consumer).catch((error) => {
    live.delete(id)
    throw error
  })
  if (!result) {
    live.delete(id)
    return null
  }
  return granted(id, hold, toBinding(result.binding))
}

/** Whether the glasses Wi-Fi link is up now, for whoever holds it. */
export function glassesWifiUp(): boolean {
  return glassesWifiBinding() !== null
}

/**
 * The link as it is now, whoever holds it, or null when it is down: for the glasses transport,
 * which carries traffic while the link is up but never keeps it up.
 */
export function glassesWifiBinding(): GlassesWifiBinding | null {
  const binding = MentraLocalNetwork?.glassesWifiLink() ?? null
  return binding ? toBinding(binding) : null
}

/** Hear the glasses Wi-Fi link go up and down, whoever holds it. */
export function onGlassesWifiUp(listener: (up: boolean) => void): () => void {
  if (!MentraLocalNetwork) return () => {}
  const subscription = MentraLocalNetwork.addListener("glassesWifiLinkChanged", ({binding}) => listener(!!binding))
  return () => subscription.remove()
}

/**
 * Hear every Wi-Fi Direct join that fails while the link is held, once per failed join, before the
 * holders' `ready()` rejects with the same error. The Mentra engine files one incident report each,
 * so no feature reports a link failure itself.
 */
export function onWifiDirectJoinFailure(listener: (failure: WifiDirectJoinFailure) => void): () => void {
  if (!MentraLocalNetwork) return () => {}
  const subscription = MentraLocalNetwork.addListener("glassesWifiJoinFailure", (event) => {
    const cause = Object.assign(new Error(event.message), event.code ? {code: event.code} : {})
    listener({error: new GlassesWifiError(event.stage, cause), consumers: event.consumers})
  })
  return () => subscription.remove()
}
