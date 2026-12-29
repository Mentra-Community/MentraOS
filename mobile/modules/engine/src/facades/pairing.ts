/**
 * pairing facade — `engine.pairing`: scan for nearby glasses + pair. Scan state
 * (searching + results) comes from the engine core store; scan/connect go over the
 * bluetooth-sdk; pair-failure / not-ready are the bluetooth-sdk events.
 *
 * (Connect-the-already-paired-default is `engine.glasses.connectDefault()`; this
 * facade is the first-time discovery + pair flow.)
 */
// Internal btsdk surface — updateBluetoothSettings (the Bluetooth Classic
// target hint) lives on the full surface, not the public entry (same reason
// the glasses facade imports internal).
import BluetoothSdk from "@mentra/bluetooth-sdk/internal"
import type {
  ConnectOptions,
  Device,
  DeviceModel,
  PairFailureEvent,
  GlassesNotReadyEvent,
  ScanDiagnostic,
} from "@mentra/bluetooth-sdk"
import {AppState} from "react-native"
import {useCoreStore} from "../stores/core"
import {useGlassesStore} from "../stores/glasses"
import {SETTINGS, useSettingsStore} from "../stores/settings"
import {hasDefaultDevice} from "../services/DeviceStoreHydration"
import {
  clearPendingSelection,
  markPendingSelection,
  projectPairingIdentity,
  snapshotPendingSelection,
  subscribePairingIdentity,
  type IdentitySnapshot,
} from "../services/PairingIdentity"
import {isGlassesConnected, isGlassesLinkLayerBusy, isGlassesReady} from "../services/GlassesReadiness"
import {
  logAutomaticReportSubmissionStatus,
  toAutomaticReportSubmissionStatus,
  type AutomaticReportSubmissionStatus,
} from "../services/AutomaticReportResult"
import {pushAllBluetoothSettings} from "../services/GlassesSettingsSync"
import {ControllerTypes, DeviceTypes, mentraLiveModelForName} from "../types"
import {submitAutomaticReport} from "./reports"

export type {IdentitySnapshot} from "../services/PairingIdentity"

export interface PairingReadyWaitOptions {
  deviceModel?: string
  deviceName?: string
  /** How long the glasses may stay silent: see {@link PAIRING_SILENCE_TIMEOUT_MS}. */
  timeoutMs?: number
  route?: string
  signal?: AbortSignal
}

/**
 * A pairing fails when the glasses don't answer, never while the person answers the phone's pairing
 * prompts. This deadline runs from the start of the wait, stops while a prompt can be up (the glasses
 * report Android bonding, or a system prompt covers the app), and starts over when it ends. A prompt the
 * person declines or leaves until the phone gives up ends the pairing through `pair_failure`.
 */
const PAIRING_SILENCE_TIMEOUT_MS = 35_000
const DEFAULT_BT_CLASSIC_TIMEOUT_MS = 1_000
const DEFAULT_PAIRING_ROUTE = "/pairing/loading"
const LOG_TAG = "PairingTimeoutReport"

function projectReadiness() {
  const s = useGlassesStore.getState()
  return {
    state: s.connection.state,
    connected: s.connection.state === "connected",
    fullyBooted: isGlassesReady(s.connection),
    bluetoothClassicConnected: s.bluetoothClassicConnected,
    bluetoothClassicProfilesConnected: s.bluetoothClassicProfilesConnected,
    bluetoothAudioRouted: s.bluetoothAudioRouted,
    audioSetup: s.audioSetup ?? ({state: "idle"} as const),
    nativeLinkBusy: isGlassesLinkLayerBusy(s.connection),
  }
}

function projectTargetReady(options: Pick<PairingReadyWaitOptions, "deviceModel" | "deviceName">): boolean {
  const {deviceModel, deviceName} = options
  const glasses = useGlassesStore.getState()

  if (deviceModel === ControllerTypes.R1) {
    if (!glasses.controllerConnected || !glasses.controllerFullyBooted) return false
    const settings = useSettingsStore.getState()
    const pairedModel = settings.getSetting(SETTINGS.default_controller.key)
    const pairedName = settings.getSetting(SETTINGS.controller_device_name.key)
    return (!deviceModel || pairedModel === deviceModel) && (!deviceName || pairedName === deviceName)
  }

  if (!isGlassesReady(glasses.connection)) return false
  const identity = projectPairingIdentity()
  if (!deviceModel && !deviceName) return true
  return (
    identity.kind === "paired" &&
    (!deviceModel || identity.model === deviceModel) &&
    (!deviceName || identity.name === deviceName)
  )
}

function subscribeTargetReady(
  options: Pick<PairingReadyWaitOptions, "deviceModel" | "deviceName">,
  cb: (ready: boolean) => void,
): () => void {
  let last = projectTargetReady(options)
  const notify = () => {
    const ready = projectTargetReady(options)
    if (ready === last) return
    last = ready
    cb(ready)
  }
  const unsubscribeGlasses = useGlassesStore.subscribe(notify)
  const unsubscribeSettings = useSettingsStore.subscribe(notify)
  return () => {
    unsubscribeGlasses()
    unsubscribeSettings()
  }
}

/** The phone may be showing a pairing prompt: Android is bonding, or a system prompt covers the app. */
function pairingPromptPending(): boolean {
  const appState = AppState.currentState
  return (
    useGlassesStore.getState().connection.state === "bonding" || appState === "inactive" || appState === "background"
  )
}

async function waitForTargetReady(options: PairingReadyWaitOptions, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve(false)
      return
    }
    if (projectTargetReady(options)) {
      resolve(true)
      return
    }

    let settled = false
    let timeout: ReturnType<typeof setTimeout> | null = null
    const cleanups: (() => void)[] = []
    const finish = (ready: boolean) => {
      if (settled) return
      settled = true
      if (timeout) clearTimeout(timeout)
      cleanups.forEach((cleanup) => cleanup())
      resolve(ready)
    }
    // The deadline: stopped while a prompt can be up, started over once it's gone.
    const updateDeadline = () => {
      if (settled) return
      if (pairingPromptPending()) {
        if (timeout) clearTimeout(timeout)
        timeout = null
      } else if (!timeout) {
        timeout = setTimeout(() => finish(projectTargetReady(options)), timeoutMs)
      }
    }

    cleanups.push(
      subscribeTargetReady(options, (ready) => {
        if (ready) finish(true)
      }),
    )
    cleanups.push(useGlassesStore.subscribe(updateDeadline))
    const appStateSubscription = AppState.addEventListener("change", updateDeadline)
    cleanups.push(() => appStateSubscription.remove())
    if (options.signal) {
      const signal = options.signal
      const onAbort = () => finish(false)
      signal.addEventListener("abort", onAbort)
      cleanups.push(() => signal.removeEventListener("abort", onAbort))
    }
    updateDeadline()
  })
}

export type PairingReadinessSnapshot = ReturnType<typeof projectReadiness>

export async function submitPairingBootTimeoutReport(params: {
  deviceModel?: string
  deviceName?: string
  showGlassesBooting: boolean
  elapsedMs: number
  route?: string
}): Promise<AutomaticReportSubmissionStatus> {
  const {deviceModel, deviceName, showGlassesBooting, elapsedMs, route = DEFAULT_PAIRING_ROUTE} = params
  const result = await submitAutomaticReport({
    kind: "automatic",
    trigger: {
      type: "automatic",
      source: "pairing_loading",
      reason: "glasses_connect_timeout",
    },
    report: {
      expectedBehavior: `Glasses should connect successfully within ${Math.round(elapsedMs / 1000)} seconds.`,
      actualBehavior: JSON.stringify(
        {
          deviceModel,
          deviceName,
          showGlassesBooting,
          elapsedMs,
          route,
        },
        null,
        2,
      ),
      systemPriority: "medium",
    },
    throttleKey: `pairing_timeout|${deviceModel || "unknown"}|${deviceName || "unknown"}`,
  })

  const status = toAutomaticReportSubmissionStatus(result)
  logAutomaticReportSubmissionStatus(LOG_TAG, status, deviceModel, deviceName)
  return status
}

async function waitForReadyDuringPairing(options: PairingReadyWaitOptions = {}): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? PAIRING_SILENCE_TIMEOUT_MS
  let showGlassesBooting = false
  const notReadySub = BluetoothSdk.addListener("glasses_not_ready", () => {
    showGlassesBooting = true
  })

  try {
    const ready = await waitForTargetReady(options, timeoutMs)

    if (!ready && !options.signal?.aborted) {
      void submitPairingBootTimeoutReport({
        deviceModel: options.deviceModel,
        deviceName: options.deviceName,
        showGlassesBooting,
        elapsedMs: timeoutMs,
        route: options.route,
      }).catch((error) => {
        console.error(`[${LOG_TAG}] Unexpected error:`, error)
      })
    }

    return ready
  } finally {
    notReadySub.remove()
  }
}

async function waitForBluetoothClassic(
  options: Pick<PairingReadyWaitOptions, "timeoutMs" | "signal"> = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_BT_CLASSIC_TIMEOUT_MS
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve(false)
      return
    }

    const initial = useGlassesStore.getState().bluetoothClassicConnected
    if (initial) {
      resolve(true)
      return
    }

    let settled = false
    let timeout: ReturnType<typeof setTimeout> | null = null
    let unsubscribe: (() => void) | null = null
    let onAbort: (() => void) | null = null

    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      if (timeout) clearTimeout(timeout)
      if (unsubscribe) unsubscribe()
      if (onAbort && options.signal) options.signal.removeEventListener("abort", onAbort)
      resolve(value)
    }

    if (options.signal) {
      onAbort = () => finish(false)
      options.signal.addEventListener("abort", onAbort)
    }

    unsubscribe = useGlassesStore.subscribe(
      (s) => s.bluetoothClassicConnected,
      (connected) => {
        if (connected) finish(true)
      },
    )

    timeout = setTimeout(() => {
      finish(useGlassesStore.getState().bluetoothClassicConnected)
    }, timeoutMs)
  })
}

export const pairing = {
  readiness: (): PairingReadinessSnapshot => projectReadiness(),
  onReadiness: (cb: (readiness: PairingReadinessSnapshot) => void): (() => void) => {
    let last = JSON.stringify(projectReadiness())
    return useGlassesStore.subscribe(() => {
      const snap = projectReadiness()
      const key = JSON.stringify(snap)
      if (key === last) return
      last = key
      cb(snap)
    })
  },
  /** Whether the exact wearable or controller selected on the scan screen is ready. */
  targetReady: (options: Pick<PairingReadyWaitOptions, "deviceModel" | "deviceName">): boolean =>
    projectTargetReady(options),
  /** Subscribe to readiness for the exact selected target, excluding stale devices. */
  onTargetReady: (
    options: Pick<PairingReadyWaitOptions, "deviceModel" | "deviceName">,
    cb: (ready: boolean) => void,
  ): (() => void) => subscribeTargetReady(options, cb),

  // --- pairing-identity lifecycle (the PairingIdentity read-model + the JS-owned
  // identity writes; promotion to `paired` only ever happens natively) ---
  /** The identity lifecycle snapshot: none | pending (chosen, never paired) | paired. */
  identity: (): IdentitySnapshot => projectPairingIdentity(),
  /** Subscribe to identity changes; fires only when the projected snapshot changes.
   * Returns an unsubscribe. */
  onIdentity: (cb: (identity: IdentitySnapshot) => void): (() => void) => subscribePairingIdentity(cb),
  /** Mark the chosen model as the pending selection (the scan-entry write); the
   * host renders it as a finish-pairing affordance until pairing succeeds. */
  markPendingSelection: (model: string) => markPendingSelection(model),

  /** Start scanning for nearby glasses. Results land on `searchResults()`/`onFound()`. */
  scan: (model: DeviceModel): Promise<void> => BluetoothSdk.startScan(model),
  /** Stop a scan started with `scan()`. */
  stopScan: (): Promise<void> => BluetoothSdk.stopScan(),
  /** The glasses this phone is still bonded with, which never unpaired. Android only: iOS can't read its bonds. */
  bondedGlasses: async (): Promise<Device | null> => {
    try {
      const bonded = await BluetoothSdk.getBondedGlasses?.()
      // A bond says nothing about firmware: the session finds out whether they support secure pairing.
      const model = bonded?.name ? mentraLiveModelForName(bonded.name) : null
      return bonded?.name && model
        ? {id: bonded.address, model, name: bonded.name, address: bonded.address}
        : null
    } catch {
      return null
    }
  },
  /** Best-effort advisory after a caller-managed scan completes empty. */
  diagnoseEmptyScan: async (model: DeviceModel): Promise<ScanDiagnostic | null> => {
    try {
      return (await BluetoothSdk.getScanDiagnostic?.(model)) ?? null
    } catch {
      return null
    }
  },
  /** Whether a scan is currently in progress. */
  scanning: (): boolean => useCoreStore.getState().searching,
  /** Subscribe to scan-in-progress changes; fires only when it changes. Returns an unsubscribe. */
  onScanning: (cb: (scanning: boolean) => void): (() => void) => useCoreStore.subscribe((s) => s.searching, cb),
  /** Whether a controller scan is currently in progress. */
  scanningController: (): boolean => useCoreStore.getState().searchingController,
  /** Subscribe to controller-scan-in-progress changes; fires only when it changes. Returns an unsubscribe. */
  onScanningController: (cb: (scanning: boolean) => void): (() => void) =>
    useCoreStore.subscribe((s) => s.searchingController, cb),
  /** Whether the phone has another Bluetooth (audio) device connected — the BT Classic pairing hint. */
  otherBtConnected: (): boolean => useCoreStore.getState().otherBtConnected,
  /** Subscribe to other-Bluetooth-device-connected changes; fires only when it changes. Returns an unsubscribe. */
  onOtherBtConnected: (cb: (connected: boolean) => void): (() => void) =>
    useCoreStore.subscribe((s) => s.otherBtConnected, cb),
  /** The current scan results (snapshot). */
  // Copy the array AND each entry: neither the list nor the Device objects may
  // leak as mutable references into the store.
  searchResults: () => useCoreStore.getState().searchResults.map((result) => ({...result})),
  /** Subscribe to scan-result changes; fires only when they change. Returns an unsubscribe. */
  onFound: (cb: (results: Device[]) => void): (() => void) => {
    let last = JSON.stringify(useCoreStore.getState().searchResults)
    return useCoreStore.subscribe(() => {
      const results = useCoreStore.getState().searchResults
      const key = JSON.stringify(results)
      if (key === last) return
      last = key
      // Copy like searchResults(): listeners must not mutate shared scan state.
      cb(results.map((result) => ({...result})))
    })
  },

  /**
   * Pair with (connect to) a discovered device. Two-phase identity: the connect
   * attempt only marks the device as pending (`saveAsDefault: false` — no eager
   * default-device write); the native layer promotes it to the default wearable
   * when pairing actually succeeds (handleDeviceReady), so an abandoned or
   * failed attempt can't leave a default identity with no paired device behind.
   */
  pair: async (device: Device, options?: ConnectOptions): Promise<void> => {
    // Pairing is the person asking for these glasses: a disconnect they made earlier no longer holds.
    await useSettingsStore.getState().setSetting(SETTINGS.glasses_user_disconnected.key, false, false)
    await pushAllBluetoothSettings(device.model)
    return BluetoothSdk.connect(device, {...options, saveAsDefault: false})
  },
  /** Set a device as the default for subsequent `glasses.connectDefault()`. */
  setDefault: (device: Device | null): Promise<void> => BluetoothSdk.setDefaultDevice(device),
  /**
   * Prime the native Bluetooth Classic audio watcher with the picked device.
   * The iOS Mentra Live flow pairs Classic audio BEFORE any BLE connect
   * exists, and native detects the pairing by matching the connected audio
   * route against its device_name — which two-phase identity no longer sets
   * at selection time. This is native-only routing state (device_name has no
   * native→JS echo): the phone's persisted identity is untouched, and
   * promotion still happens only at pairing success.
   */
  setBluetoothClassicTarget: (device: Device): Promise<void> =>
    BluetoothSdk.updateBluetoothSettings({device_name: device.name}),
  /**
   * Abandon an in-flight pairing attempt (back-out, failure retry, conflict
   * retry) without destroying an existing pairing. The decision comes from the
   * LIVE hydrated default-device read — never from flow-entry state, because a
   * pairing can PROMOTE while the flow is open (the glasses finish pairing
   * even as the user backs out of the UI), and an entry snapshot would forget
   * that brand-new pairing:
   * - Default device exists and glasses are connected (nothing in flight — an
   *   attempt drops the link first): stop the scan, touch nothing else.
   * - Default device exists with an attempt in flight: cancel it, then re-seed
   *   the native identity from the phone's persisted settings — the attempt's
   *   connect-by-name overwrote the native device_name, so a later
   *   connectDefault() would otherwise target the abandoned device.
   * - No default device (genuinely unpaired attempt): also forget, clearing
   *   the partial native pairing state.
   * Native read failures preserve identity; explicit cancellation rejects so
   * the host can offer retry. The `pending_wearable` marker is left for "finish
   * pairing" unless the user explicitly cancels the unfinished selection.
   */
  abandonAttempt: async (options?: {clearPendingSelection?: boolean}): Promise<void> => {
    const selection = snapshotPendingSelection()
    const identity = projectPairingIdentity()
    if (identity.kind === "paired" && identity.model.includes(DeviceTypes.SIMULATED)) {
      // Phone Mode: the scan swapped the native Simulated glasses out for the
      // scanned model's driver, which stopped the phone mic and left no glasses
      // (the store still reads "connected", so the branch below would only stop
      // the scan). Put the phone back in Phone Mode.
      console.log("PairingIdentity: abandonAttempt — Phone Mode; stopping scan and restoring the simulated glasses")
      await BluetoothSdk.stopScan()
      await BluetoothSdk.connectSimulated()
      if (options?.clearPendingSelection && selection) await clearPendingSelection(selection)
      return
    }
    const nativeHasDefault = await hasDefaultDevice().catch((error) => {
      // Explicit cancellation must show its retry affordance when cleanup
      // cannot establish ownership; ordinary back-out still preserves pairing.
      if (options?.clearPendingSelection) throw error
      return true
    })
    if (nativeHasDefault && isGlassesConnected(useGlassesStore.getState().connection)) {
      // Still connected means no connect attempt is in flight (an attempt drops
      // the existing link first): the user browsed the scan and backed out.
      // Stop the scan and leave the live pairing untouched.
      console.log("PairingIdentity: abandonAttempt — pairing intact and connected; stopping scan only")
      await BluetoothSdk.stopScan()
    } else if (projectPairingIdentity().kind === "paired") {
      // The persisted settings describe a COMPLETE pairing: restore it to
      // native (the attempt's connect-by-name overwrote the native
      // device_name; and if native somehow lost its default entirely, this
      // repairs the divergence instead of forgetting a real pairing).
      console.log("PairingIdentity: abandonAttempt — preserving pairing; attempt cancelled, native identity re-seeded")
      await BluetoothSdk.disconnect()
      await pushAllBluetoothSettings()
    } else if (nativeHasDefault) {
      // Mid-relay: native promoted and its echoes are still landing — the
      // incomplete JS snapshot must not be pushed over the fresher native
      // identity (the on-connect replay's race). Native holds the truth.
      console.log("PairingIdentity: abandonAttempt — preserving pairing; JS identity mid-relay, native kept as-is")
      await BluetoothSdk.disconnect()
    } else {
      // Partial attempt: forget owns teardown. Do NOT disconnect() first — that
      // nulls the MentraLive SGC and used to skip Classic removeBond, leaving
      // IBRT ACL up so glasses never re-advertise for the next scan.
      console.log("PairingIdentity: abandonAttempt — no pairing on either layer; forgetting the partial attempt")
      await BluetoothSdk.forget()
    }
    if (options?.clearPendingSelection && selection) {
      await clearPendingSelection(selection)
    }
  },

  /** Subscribe to pairing failures; returns an unsubscribe. */
  onPairFailure: (cb: (event: PairFailureEvent) => void): (() => void) => {
    const sub = BluetoothSdk.addListener("pair_failure", cb)
    return () => sub.remove()
  },
  /** Subscribe to glasses-not-ready events during pairing; returns an unsubscribe. */
  onGlassesNotReady: (cb: (event: GlassesNotReadyEvent) => void): (() => void) => {
    const sub = BluetoothSdk.addListener("glasses_not_ready", cb)
    return () => sub.remove()
  },
  /**
   * Wait for the selected glasses to be ready. False once they stay silent past the deadline, which never
   * runs while the person answers the phone's pairing prompts; engine files the timeout diagnostic.
   */
  waitForReady: waitForReadyDuringPairing,
  /** Wait briefly for Bluetooth Classic to come up after BLE pairing. */
  waitForBluetoothClassic,
}
