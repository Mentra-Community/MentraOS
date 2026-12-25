/**
 * OtaInstallCoordinator — engine-owned OTA install state machine (WP 8B).
 *
 * Owns every timer/retry/sequencing rule that used to live in the host screen
 * `mobile/src/app/ota/progress.tsx`: the global session timeout, serialized
 * ota_start retries, the stuck-at-zero watchdog, the progress-stall watchdog keyed
 * on a staleness signature, connect-edge arbitration (initial mount vs
 * reconnect vs post-APK reboot), the ota_query_status reply fallback, the ping
 * keepalive, the ota_start_ack / mtk_update_complete listeners, and terminal
 * cleanup. The host progress screen is a pure renderer over
 * `snapshot()`/`onSnapshot()` plus the `attach()/detach()/retry()/finish()`
 * commands (exposed as `engine.ota.installSession`).
 *
 * The reaction pass mirrors the old component's effect ordering: a
 * pass diffs the store-derived inputs (connected / otaStatus / otaProgress /
 * displayState / stall signature) exactly like the old effect dep arrays, and
 * state written mid-pass queues a follow-up pass — the same way a setState
 * during React effects scheduled a re-render after the current effect batch.
 */
import {Platform} from "react-native"
import BluetoothSdk, {type OtaProgress, type OtaStatus} from "@mentra/bluetooth-sdk"
import GlobalEventEmitter from "../utils/GlobalEventEmitter"
import {isGlassesConnected, useGlassesStore} from "../stores/glasses"
import {refreshOtaManifestUrl, resolveOtaManifestUrl} from "./otaManifestUrl"
import {hotspotOtaTransport, type HotspotOtaProgress, type HotspotOtaPhase} from "./HotspotOtaTransport"
import {OTA_ERROR_ENGLISH_COPY, OtaCopyError, phoneOtaErrorCopyKey} from "./OtaErrorMapping"
import type {OtaArtifactFailure} from "./OtaArtifactFailure"
import {waitForOtaInternet} from "./OtaInternetRecovery"
import {getConfigValues} from "../runtime/bootstrap"
import {submitOtaFailureReport, type OtaFailureReason} from "./OtaFailureReportService"
import {isReportedWifiDirectJoinFailure} from "./WifiDirectJoinReportService"
import {OtaArtifactError, type OtaArtifactDownloadProgress} from "./OtaArtifactDownloader"
import {otaAutoChainPlannedUpdates} from "./OtaAutoChain"
import {
  installPartsPercent,
  parallelInstallParts,
  PART_ORDER,
  plannedInstallParts,
  sequentialInstallParts,
  settledPart,
  type OtaInstallPart,
} from "./otaInstallParts"
import {otaDeviceSessionRevision, subscribeOtaDeviceSession} from "./OtaDeviceSession"
import {checkCurrentGlassesForUpdate, isOtaCheckForCurrentDevice} from "./OtaUpdateCheckService"
import {currentOtaModelProfile} from "./currentOtaModelProfile"
import {hotspotOtaVersionFor, isPhoneOtaProfile} from "./otaModelProfile"
import {installBesOverPhoneBle, PHONE_BES_SESSION_ID, routesBesOverPhoneBle} from "./phoneBesBleOta"
import {
  besNotVerified,
  watchBesVersionAfterRestart,
  type BesVersionAfterRestart,
} from "./besVersionAfterRestart"
import {glassesTransport} from "@mentra/bluetooth-sdk/transport"
import {PHONE_ASG_SESSION_ID, planLive2AsgStep, runLive2AsgStep} from "./live2AsgUpdate"
import type {OtaCheckCurrentGlassesResult} from "./OtaUpdateCheckService"
import {deriveDisplayState, type DisplayState} from "./otaDisplayState"
import {
  BES_CONTINUE_LOCKOUT_MS,
  BES_RESTART_TIMEOUT_MS,
  DOWNLOAD_STUCK_TIMEOUT_MS,
  GLOBAL_OTA_TIMEOUT_MS,
  LEGACY_APK_COMPLETION_SETTLE_MS,
  LEGACY_BES_CONTINUE_LOCKOUT_MS,
  LEGACY_BES_RESTART_TIMEOUT_MS,
  LEGACY_DOWNLOAD_STUCK_TIMEOUT_MS,
  LEGACY_GLOBAL_OTA_TIMEOUT_MS,
  LEGACY_MTK_INSTALL_TIMEOUT_MS,
  LEGACY_MTK_SIM_CAP_PERCENT,
  LEGACY_MTK_SIM_FLOOR_PERCENT,
  LEGACY_MTK_SIM_TICK_MS,
  LEGACY_MTK_STALL_DETECT_MS,
  LEGACY_MTK_STALL_ZONE_MAX_PERCENT,
  LEGACY_MTK_STALL_ZONE_MIN_PERCENT,
  LEGACY_PING_INTERVAL_MS,
  LEGACY_PROGRESS_TIMEOUT_MS,
  LEGACY_RETRY_INTERVAL_MS,
  MAX_RETRIES,
  MTK_INSTALL_TIMEOUT_MS,
  OtaProgressMessages,
  PING_INTERVAL_MS,
  PROGRESS_TIMEOUT_MS,
  QUERY_REPLY_TIMEOUT_MS,
  RETRY_INTERVAL_MS,
  VERSION_CHANGE_VERSION_POLL_MS,
  isLegacyShapedOtaSession,
  isLegacyShapedOtaStatus,
  selectOtaProtocolProfile,
  type OtaProtocolProfile,
} from "./otaInstallPolicy"

/** How long a reconnect after a phone BES install may wait for the glasses to report the target. */
const LIVE2_BES_VERIFY_MS = 20_000
/**
 * Live 2: from the BES's Apply until the glasses report its new version, when the BES runs
 * beside a system or client update: its restart, the Bluetooth reconnect and version_info.
 */
const LIVE2_BES_LEG_VERIFY_MS = 180_000

/**
 * Live 2's update as the phone runs it: the BES over the phone's BLE and the system or client
 * over the glasses' update handlers, side by side. Each leg finishes on its own; the update
 * finishes when both have.
 */
export type {OtaInstallPart} from "./otaInstallParts"
export {installPartsPercent, sequentialInstallParts} from "./otaInstallParts"

type PhoneLegs = {
  /** The BES leg's own progress, or null when the update has no BES. */
  bes: OtaStatus | null
  hasBes: boolean
  /** The glasses report the BES this update installs. */
  besDone: boolean
  asg: OtaStatus | null
  asgType: "mtk" | "apk"
  failed: boolean
  /** The leg whose failure ended the update. */
  failedLeg: "asg" | "bes" | null
}

/**
 * The ASG build number the protocol policy may read. Live 2's ASG client runs the unified
 * `ota_status` protocol but reports build 1, which would read as a pre-37 legacy client; with no
 * build number the policy decides from the shape of what the glasses send instead.
 */
function protocolBuildNumber(buildNumber: string | null | undefined): string | null | undefined {
  return currentOtaModelProfile() === "live2_sw5100" ? null : buildNumber
}

/**
 * Live 2: a step the glasses or the phone reported finished, which counts only once the glasses
 * report its target version. `timer` is the deadline after which the old version is a failure.
 */
type Live2VersionCheck = {
  step: "bes"
  target: string
  timer: ReturnType<typeof setTimeout> | null
  /** What the glasses reported since the BES restarted, as opposed to the version cached before it. */
  reports: BesVersionAfterRestart
}

function isTerminalForWatchdog(d: DisplayState): boolean {
  return d === "complete" || d === "failed" || d === "restarting"
}

/** Non-empty when glasses are actively reporting work — drives stall timeout reset. */
function buildProgressStalenessSignature(
  otaStatus: OtaStatus | null,
  otaProgress: OtaProgress | null,
  displayState: DisplayState,
): string {
  if (displayState !== "starting" && displayState !== "updating") return ""
  if (otaStatus && (otaStatus.status === "in_progress" || otaStatus.status === "step_complete")) {
    return `s:${otaStatus.sessionId}|${otaStatus.status}|${otaStatus.phase}|${otaStatus.stepType}|${otaStatus.stepPercent}|${otaStatus.overallPercent}`
  }
  // BES download completion still waits for install events. Keep the stall
  // watchdog armed for both protocols so a missing handoff cannot hang forever.
  if (otaStatus?.stepType === "bes" && otaStatus.phase === "download" && otaStatus.status === "complete") {
    return "s:bes-download-complete-await-install"
  }
  if (otaProgress && (otaProgress.status === "PROGRESS" || otaProgress.status === "STARTED")) {
    return `p:${otaProgress.currentUpdate}|${otaProgress.stage}|${otaProgress.status}|${otaProgress.progress}`
  }
  return ""
}

function progressTimeoutDurationMs(
  otaStatus: OtaStatus | null,
  otaProgress: OtaProgress | null,
  legacySession: boolean,
): number {
  if (otaStatus?.stepType === "mtk" && otaStatus.phase === "install") {
    return legacySession ? LEGACY_MTK_INSTALL_TIMEOUT_MS : MTK_INSTALL_TIMEOUT_MS
  }
  if (otaProgress?.currentUpdate === "mtk" && otaProgress.stage === "install") {
    return legacySession ? LEGACY_MTK_INSTALL_TIMEOUT_MS : MTK_INSTALL_TIMEOUT_MS
  }
  return legacySession ? LEGACY_PROGRESS_TIMEOUT_MS : PROGRESS_TIMEOUT_MS
}

/** The session's last step is installing: everything it needed has been downloaded. */
export function isLastStepInstalling(otaStatus: OtaStatus | null): boolean {
  return (
    otaStatus?.status === "in_progress" &&
    otaStatus.phase === "install" &&
    otaStatus.totalSteps > 0 &&
    otaStatus.currentStep >= otaStatus.totalSteps
  )
}

function latestPercentForStuck(otaStatus: OtaStatus | null, otaProgress: OtaProgress | null): number {
  if (otaProgress?.progress != null) return otaProgress.progress
  if (otaStatus?.status === "in_progress" || otaStatus?.status === "step_complete") {
    return Math.max(otaStatus.overallPercent ?? 0, otaStatus.stepPercent ?? 0)
  }
  return 0
}

/**
 * "idle" ota_status means the glasses have no active session — that is NOT a
 * recovery signal, so the query-reply fallback must keep firing and retry
 * ota_start. Only treat real progress or a non-idle ota_status as a useful
 * reply that cancels the fallback.
 */
function hasRecoveringOtaReply(otaStatus: OtaStatus | null, otaProgress: OtaProgress | null): boolean {
  // OtaService projects status into legacy progress too: idle becomes STARTED.
  // Neither that projection nor progress retained across reboot proves activity.
  if (otaStatus) return otaStatus.status !== "idle"
  return !!otaProgress
}

/** Read model the host progress screen renders from. */
export interface OtaInstallSnapshot {
  displayState: DisplayState
  errorMsg: string
  errorCopyKey?: string | null
  continueButtonDisabled: boolean
  connected: boolean
  otaStatus: OtaStatus | null
  otaProgress: OtaProgress | null
  /**
   * Display-only simulated percent for legacy (< 37) MTK install stalls (WP 8C-e), or
   * null. The MTK system install goes quiet around 49-50%; the legacy screen simulated
   * +1% ticks up to 60% purely to reassure the user. Render max(real, simulated).
   */
  mtkInstallStallSimulatedPercent: number | null
  /** True for a downgrade (version-change) session — the UI narrates it differently. */
  isVersionChange: boolean
  /** True once the glasses reported the exact pinned target (the downgrade truly completed). */
  versionChangeConverged: boolean
  /**
   * Sub-phase of the downgrade detour for the progress narrative, or null when not
   * in one: "installing" before the handoff, "restarting" while the glasses are dark
   * (uninstall / factory flicker / target install), "verifying" once reconnected and
   * checking the version. Completion is the "complete" displayState.
   */
  versionChangePhase: "installing" | "restarting" | "verifying" | null
  /** Pre-ota_start phone staging/join state for a hotspot attempt. */
  hotspotPhase: HotspotOtaPhase
  hotspotArtifactPercent: number | null
  hotspotArtifact: OtaArtifactDownloadProgress | null
  /** Known transport for this install; recovered device sessions may not report it. */
  transport: "wifi" | "hotspot" | null
  /** Each part of the update and how far it is, in the order the screen lists them. */
  parts: OtaInstallPart[]
}

type OtaStartOutcome = "pending" | "acknowledged" | "rejected"

interface OtaStartOwnership {
  outcome: OtaStartOutcome
  promise: Promise<void>
  // The session cap belongs to the attempt, not the mounted view. It starts when the device
  // starts updating (startAttemptDeadline), not while the phone prepares: downloading the
  // system update over a slow link took 16 minutes of the 20 on 2026-12-09.
  deadlineAt: number | null
  versionChangeTarget?: number
}

class OtaInstallCoordinator {
  constructor() {
    subscribeOtaDeviceSession(() => {
      this.detach()
      this.otaStartOwnership = null
      this.preparedCheckResult = null
      this.selectedTransport = "wifi"
      this.observedTransport = null
      this.hotspotPhase = "idle"
      this.hotspotArtifactPercent = null
      this.hotspotArtifact = null
      this.resetSessionState()
      // Release the old phone endpoint. An in-flight preparation fences itself before BLE work.
      void hotspotOtaTransport.teardown().catch(() => {})
      this.emitInternalChange()
    })
  }

  private attached = false
  private preparedCheckResult: OtaCheckCurrentGlassesResult | null = null
  private selectedTransport: "wifi" | "hotspot" = "wifi"
  // The default send policy is not evidence about an adopted device session.
  private observedTransport: "wifi" | "hotspot" | null = null
  private hotspotPhase: HotspotOtaPhase = "idle"
  private hotspotArtifactPercent: number | null = null
  private hotspotArtifact: OtaArtifactDownloadProgress | null = null
  // A Live 2 step the phone runs (BES over BLE, system or client over the update handlers): its
  // own progress, standing in for the glasses' ota_status.
  private phoneStepStatus: OtaStatus | null = null
  private phoneLegs: PhoneLegs | null = null

  // Genuinely session-local state (was component state/refs).
  private errorMsg = ""
  private errorCopyKey: string | null = null
  private reportAttemptId = `${Date.now()}-0`
  private reportAttemptSequence = 0
  private finishCompletion: {attemptId: string; deviceRevision: number; promise: Promise<void>} | null = null
  private versionChangeReconnected = false
  private sawReconnectEdge = false
  private continueButtonDisabled = false
  // True once this session reported an APK step. After an APK install the ASG
  // process restarts with a new build number, so finish() must clear the stale
  // one before check-for-updates re-checks (mirrors the legacy screen).
  private apkStepSeen = false
  private prevConnected = false

  // Legacy (< 37) compatibility state, ported from progress-legacy.tsx (WP 8C).
  // Build number at session start — legacy APK completion is detected by the build
  // number increasing past it when the explicit reconnect status never arrives.
  private initialBuildNumber: string | null = null
  // Captured with initialBuildNumber: whether the selected update includes an APK step.
  private apkExpectedInSession = false
  // Latched when the legacy build-number completion fires; projected as "complete".
  private apkCompletedViaBuildIncrease = false
  // The split routes selected legacy/unified behavior before navigation. Keep
  // that choice sticky while an APK step upgrades ASG mid-flow.
  private protocolProfile: OtaProtocolProfile | null = null

  // BES reboot recovery. Native bridges normalize explicit BES success to a
  // terminal status; pre-37 flows additionally retain the legacy screen's
  // lost-FINISHED fallback. Completion still requires a BES-specific observed
  // disconnect -> reconnect lifecycle, never the generic session reconnect flag.
  private besRestartExpected = false
  private besRestartDisconnectObserved = false
  private besRestartRecovery: "awaiting" | "complete" | null = null

  // Downgrade detour (version-change mode). Captured at attach from the selected
  // update: the pinned target is a LOWER build, executed by the recovery worker via
  // uninstall->reinstall, so the phone must NOT drive ota_start on the intermediate
  // reconnect (the passive factory build) and completion is exact-version
  // convergence, not a build-number increase.
  private versionChangeSession = false
  private versionChangeTarget: number | null = null
  // Set once ASG reports the apk install has started (the handoff point after which
  // ASG dies and the recovery worker owns the transaction).
  private versionChangeInstallStarted = false
  // Latched when a reconnect reports buildNumber === versionChangeTarget.
  private versionChangeConverged = false
  /** Live 2: the glasses came back already running every target version of this update. */
  private targetsReached = false
  /** The glasses' OTA session when they acknowledged this attempt's ota_start (null before): a later one is this install. */
  private priorSessionId: string | null = null
  /** Live 2: the finished step whose target version the glasses have not reported yet. */
  private live2VersionCheck: Live2VersionCheck | null = null
  // Set when the glasses download the pin as the first step of a firmware pass: they hand it
  // to recovery themselves after the firmware reboot (the detour only lands on the new MTK
  // slot), so the firmware's completion starts the detour wait instead of ending the pass.
  // Older glasses plan no apk step next to firmware in a downgrade and keep the two passes.
  private versionChangeAfterReboot = false
  // Holds a legacy apk install FINISHED out of "complete" for the settle window.
  private legacyApkSettleHold = false
  // Display-only legacy MTK install stall simulation.
  private mtkSimulatedPercent: number | null = null
  private lastRealMtkProgress = 0

  // Timer handles
  private globalTimeout: ReturnType<typeof setTimeout> | null = null
  private globalTimeoutStarted = false
  private retryTimeout: ReturnType<typeof setTimeout> | null = null
  private stuckTimeout: ReturnType<typeof setTimeout> | null = null
  private progressTimeout: ReturnType<typeof setTimeout> | null = null
  private progressTimeoutMs = 0
  private pingInterval: ReturnType<typeof setInterval> | null = null
  private detourVersionPoll: ReturnType<typeof setInterval> | null = null
  private queryReplyTimeout: ReturnType<typeof setTimeout> | null = null
  private continueLockoutTimer: ReturnType<typeof setTimeout> | null = null
  private restartRecoveryTimeout: ReturnType<typeof setTimeout> | null = null
  private legacyApkSettleTimer: ReturnType<typeof setTimeout> | null = null
  private mtkStallDetectTimer: ReturnType<typeof setTimeout> | null = null
  private mtkSimTickTimer: ReturnType<typeof setInterval> | null = null

  // Request / retry bookkeeping (no glasses source)
  // At most one apk-install status poll in flight (native rejects concurrent queries).
  private apkInstallPollInFlight = false
  // The native SDK owns one ota_start request until its application-level ack or
  // timeout. Keep pending ownership across attach/detach, and retain the settled
  // outcome while attached so Retry/query fallback cannot reinterpret an accepted
  // command as permission to start a second OTA transaction.
  private otaStartOwnership: OtaStartOwnership | null = null
  private hasFirstActivity = false
  // Stuck-at-zero watchdog clears only on real byte/percent progress; "first activity"
  // alone (e.g. ota_status with stepPercent=0) used to clear it too eagerly.
  private hasFirstNonZeroProgress = false
  private retryCount = 0

  // Log displayState transitions only (not every pass).
  private prevDisplayState: DisplayState | null = null

  // Last-handled reaction inputs — the equivalents of the old effect dep arrays.
  private lastConnected = false
  private lastOtaStatus: OtaStatus | null = null
  private lastOtaProgress: OtaProgress | null = null
  private lastBuildNumber = ""
  private lastDisplayState: DisplayState | null = null
  private lastStallSig = ""
  private downloadStepKey = ""
  private downloadByteHighWater = 0

  // Reaction pass re-entrancy guard (mirrors React deferring a setState-during-
  // effects re-render until the current effect batch finished).
  private reacting = false
  private reactQueued = false

  private storeUnsubscribe: (() => void) | null = null
  private snapshotCheckers = new Set<() => void>()

  // --- public surface (engine.ota.installSession) ---

  /** Select the transport at the existing install entry point before the progress route attaches. */
  prepare(checkResult: OtaCheckCurrentGlassesResult): "wifi" | "hotspot" {
    if (!isOtaCheckForCurrentDevice(checkResult)) throw new Error("The checked glasses have changed")
    const state = useGlassesStore.getState()
    const hotspotSupported = hotspotOtaVersionFor(currentOtaModelProfile(), state.hotspotOtaVersion) === 1
    // A host's offline otaSource can only serve the files itself, over the glasses' hotspot.
    if (getConfigValues().otaSource && !hotspotSupported) {
      throw new Error("These glasses can't take an update from this app's files: they have no OTA hotspot")
    }
    if (!hotspotSupported && !state.wifiStatusKnown) {
      throw new Error("Glasses Wi-Fi status is not available")
    }
    const wifiConnected = state.wifi.state === "connected"
    if (!wifiConnected && !hotspotSupported) {
      throw new Error("Connected glasses require Wi-Fi for OTA")
    }
    this.reportAttemptId = `${Date.now()}-${++this.reportAttemptSequence}`
    this.preparedCheckResult = checkResult
    this.selectedTransport = hotspotSupported ? "hotspot" : "wifi"
    this.observedTransport = this.selectedTransport
    this.hotspotPhase = "idle"
    this.hotspotArtifactPercent = null
    this.hotspotArtifact = null
    this.emitInternalChange()
    return this.selectedTransport
  }

  private initializeCheckedInstall(selected: OtaCheckCurrentGlassesResult["updateInfo"]): void {
    const target =
      selected?.isDowngrade && typeof selected.versionCode === "number" && selected.versionCode > 0
        ? selected.versionCode
        : null
    this.versionChangeSession = target !== null
    this.versionChangeTarget = target
    if (target !== null) {
      console.log(`[OTA_PROGRESS] version-change (downgrade) session, target=${target}`)
    }
  }

  /**
   * Bind the state machine to a mounted progress screen. Idempotent per
   * attach/detach cycle. Runs the initial-mount arbitration (send ota_start
   * when connected with no session; otherwise ota_query_status + reply
   * fallback) and starts reacting to store changes + BLE OTA events.
   */
  attach(): void {
    if (this.attached) return
    this.attached = true
    this.resetSessionState()
    const initialState = useGlassesStore.getState()
    this.protocolProfile = selectOtaProtocolProfile(
      this.otaStatusForAttempt(initialState.otaStatus),
      this.otaProgressForAttempt(initialState.otaProgress),
      protocolBuildNumber(initialState.buildNumber),
    )
    // A late completion from the previous OTA step can clear the store's offer
    // between check and mount. Keep this install bound to its prepared check.
    const selected = this.preparedCheckResult ? this.preparedCheckResult.updateInfo : initialState.otaUpdateAvailable
    this.initializeCheckedInstall(selected)
    const recoveryTarget = this.otaStartOwnership?.versionChangeTarget
    if (this.otaStartOwnership?.outcome === "acknowledged" && recoveryTarget !== undefined) {
      // The progress route is an observer of this acknowledged install. A remount
      // must retain its exact target and original deadline even after ASG reports idle.
      this.versionChangeSession = true
      this.versionChangeTarget = recoveryTarget
      this.versionChangeInstallStarted = true
      this.hasFirstActivity = true
      this.hasFirstNonZeroProgress = true
      this.maybeStartGlobalTimeout()
    }
    this.prevConnected = isGlassesConnected(useGlassesStore.getState().connection)
    this.storeUnsubscribe = useGlassesStore.subscribe(() => this.react())
    // Mount pass: every reaction block runs once (like all effects on mount),
    // then any passes queued by state written during the blocks.
    this.reacting = true
    try {
      this.runPass(true)
      while (this.reactQueued) {
        this.reactQueued = false
        this.runPass(false)
      }
    } finally {
      this.reacting = false
    }
  }

  /**
   * Unbind the progress view and clear its timers/subscriptions/listeners.
   * Pending native commands and acknowledged downgrade recovery ownership
   * survive a same-process remount; other rendering state is reset.
   */
  detach(): void {
    if (!this.attached) return
    this.attached = false
    if (this.storeUnsubscribe) {
      this.storeUnsubscribe()
      this.storeUnsubscribe = null
    }
    GlobalEventEmitter.off("ota_start_ack", this.handleAck)
    GlobalEventEmitter.off("mtk_update_complete", this.handleMtkComplete)
    GlobalEventEmitter.off("glasses_session_changed", this.handleGlassesSessionChanged)
    this.clearAllOtaTimers()
    this.clearContinueLockoutTimer()
    // A downgrade recovery worker can outlive both the command and its wiped ASG
    // status. Keep that acknowledged attempt until exact-target convergence.
    if (this.otaStartOwnership?.outcome !== "pending" && !this.isInVersionChangeDetour()) {
      this.otaStartOwnership = null
    }
    this.resetSessionState()
  }

  /** Retry after a failure: clear state and re-send ota_start (if connected). */
  retry(): void {
    // While the recovery worker owns the detour (apk install latched, not yet
    // converged), the phone must not drive: an ota_start now would push the
    // factory/surviving build into a parallel download-install, and a second
    // handoff would begin()/REPLACE the live transaction under the running
    // worker. Retry just re-enters the reconcile wait — convergence or the
    // session timeout decides the real outcome.
    if (this.isInVersionChangeDetour()) {
      console.log("[OTA_PROGRESS] retry during version-change detour — re-entering wait (no ota_start)")
      this.setErrorMsg("")
      this.emitInternalChange()
      return
    }
    // The phone runs a Live 2 update itself: once a watchdog failed it and its link was taken down, that
    // run can't go on, and no glasses session is there to reconcile with. A BES write still under way
    // is left alone.
    const legs = this.phoneLegs
    if (this.errorMsg && legs && !legs.failed && (!legs.hasBes || legs.besDone)) {
      legs.failed = true
      if (this.otaStartOwnership) this.otaStartOwnership.outcome = "rejected"
    }
    const store = useGlassesStore.getState()
    // A failed phone-run step is this session's authoritative status, not the idle glasses.
    const otaStatus = this.phoneStepStatus ?? store.otaStatus
    const otaProgress = store.otaProgress
    const authoritativeFailure = legs?.failed || otaStatus?.status === "failed" || otaProgress?.status === "FAILED"
    const hasUnfinishedSession =
      (!!otaStatus &&
        otaStatus.status !== "idle" &&
        otaStatus.status !== "failed" &&
        otaStatus.status !== "complete") ||
      (!!otaProgress && otaProgress.status !== "FAILED" && otaProgress.status !== "FINISHED")
    const shouldReconcile =
      this.otaStartOwnership?.outcome === "pending" ||
      (!authoritativeFailure &&
        (this.otaStartOwnership?.outcome === "acknowledged" || this.hasFirstActivity || hasUnfinishedSession))

    if (shouldReconcile) {
      console.log("[OTA_PROGRESS] retry pressed for an existing OTA session — reconciling without ota_start")
      this.clearPerStepTimers()
      this.clearLegacyApkSettleTimer()
      this.clearMtkSimulationTimers()
      this.clearContinueLockoutTimer()
      this.setErrorMsg("")
      this.maybeStartGlobalTimeout()
      // An unprepared hotspot start arms it once the person has answered the join prompt.
      if (this.selectedTransport === "wifi" || this.hotspotServing()) this.maybeArmStuckWatchdog()
      if (isGlassesConnected(store.connection)) {
        if (this.otaStartOwnership?.outcome === "pending") {
          void this.sendOtaStartWithWatchdogs()
        } else {
          void BluetoothSdk.queryOtaStatus().catch(() => {})
          this.armQueryReplyFallback("retry")
        }
      }
      return
    }

    console.log("[OTA_PROGRESS] retry pressed after a rejected or terminal attempt — starting a fresh ota_start")
    // Batch like the old event handler: React ran the whole handler (including
    // the ota_start send) before re-rendering + re-running effects.
    const wasReacting = this.reacting
    this.reacting = true
    try {
      this.clearPerStepTimers()
      this.clearLegacyApkSettleTimer()
      this.clearMtkSimulationTimers()
      this.clearContinueLockoutTimer()
      this.retryCount = 0
      if (!this.prepareFreshOtaStartAttempt()) return
      // A terminal recovery result released the previous detour. Its reconnect
      // cannot count as verification of the new install attempt.
      this.versionChangeReconnected = false
      this.resetBesRestartAttempt()
      this.clearLive2VersionCheck()
      this.phoneStepStatus = null
      this.phoneLegs = null
      this.setSawReconnectEdge(false)
      this.setErrorMsg("")
      this.setContinueButtonDisabled(false)
      this.setLegacyApkSettleHold(false)
      this.setMtkSimulatedPercent(null)
      this.lastRealMtkProgress = 0
      store.setOtaProgress(null)
      store.setOtaStatus(null)
      if (isGlassesConnected(useGlassesStore.getState().connection)) {
        void this.sendOtaStartWithWatchdogs()
      }
    } finally {
      this.reacting = wasReacting
    }
    if (!wasReacting) this.react()
  }

  /**
   * Terminal-state cleanup half of the old Continue/Done handlers (navigation
   * stays in the screen): clear the selected update, and after an APK step
   * clear the stale build number so the next check re-reads version_info.
   */
  finish(): Promise<void> {
    const deviceRevision = otaDeviceSessionRevision()
    const attemptId = this.reportAttemptId
    const existing = this.finishCompletion
    if (existing?.attemptId === attemptId && existing.deviceRevision === deviceRevision) return existing.promise

    const usedHotspot = this.selectedTransport === "hotspot" || hotspotOtaTransport.isServing()
    let resolve!: () => void
    let reject!: (error: unknown) => void
    const promise = new Promise<void>((done, failed) => {
      resolve = done
      reject = failed
    })
    const completion = {attemptId, deviceRevision, promise}
    // Publish before cleanup notifies subscribers, so every completion caller
    // shares this install's teardown and single Internet recovery deadline.
    this.finishCompletion = completion
    const isCurrent = () =>
      this.finishCompletion === completion &&
      this.reportAttemptId === attemptId &&
      otaDeviceSessionRevision() === deviceRevision
    void (async () => {
      await this.cleanupFinishedInstall()
      // Recovery does not imply request success: the final check owns its result.
      // An offline otaSource needs no Internet for the final check.
      if (usedHotspot && Platform.OS === "android" && !getConfigValues().otaSource) await waitForOtaInternet(isCurrent)
    })().then(resolve, (error) => {
      if (this.finishCompletion === completion) this.finishCompletion = null
      reject(error)
    })
    return promise
  }

  private async cleanupFinishedInstall(): Promise<void> {
    if (this.otaStartOwnership?.outcome !== "pending") {
      this.otaStartOwnership = null
      this.observedTransport = null
      this.emitInternalChange()
    }
    useGlassesStore.getState().setOtaUpdateAvailable(null)
    if (this.apkStepSeen) {
      useGlassesStore.getState().setGlassesInfo({buildNumber: ""})
    }
    await this.teardownHotspotTransport()
  }

  /**
   * Abandon an interrupted session (the super-mode skip): terminal cleanup
   * plus dropping the session's status/progress read-state, so
   * deriveDisplayState doesn't resurrect the stale install when the host
   * navigates away and back through /ota routes.
   */
  async discard(): Promise<void> {
    const deviceRevision = otaDeviceSessionRevision()
    // Abandonment has no final Internet check. Cancel any pending recovery and
    // wait only for local transport cleanup before leaving the install screen.
    this.finishCompletion = null
    await this.cleanupFinishedInstall()
    if (deviceRevision !== otaDeviceSessionRevision()) return
    const store = useGlassesStore.getState()
    store.setOtaStatus(null)
    store.setOtaProgress(null)
  }

  snapshot(): OtaInstallSnapshot {
    const state = useGlassesStore.getState()
    const connected = isGlassesConnected(state.connection)
    const otaStatus = this.otaStatusForAttempt(state.otaStatus)
    const otaProgress = this.otaProgressForAttempt(state.otaProgress)
    const displayState = deriveDisplayState({
      otaStatus,
      otaProgress,
      connected,
      errorMsg: this.errorMsg,
      sawReconnectEdge: this.sawReconnectEdge,
      legacyApkSettleHold: this.legacyApkSettleHold,
      apkCompletedViaBuildIncrease: this.apkCompletedViaBuildIncrease,
      besRestartRecovery: this.besRestartRecovery,
      versionChangeConverged: this.versionChangeConverged,
      targetsReached: this.targetsReached,
      versionUnverified: this.live2VersionUnverified(),
      versionChangeSession: this.versionChangeSession,
      versionChangeAfterReboot: this.versionChangeAfterReboot && this.isInVersionChangeDetour(),
    })
    const updates = this.preparedCheckResult?.updates ?? []
    const parts = plannedInstallParts(
      this.phoneLegs
        ? parallelInstallParts(
            this.phoneLegs,
            this.hotspotPhase !== "idle",
            this.hotspotPhase === "downloading" ? this.hotspotArtifact : null,
          )
        : sequentialInstallParts(updates, otaStatus, this.mtkSimulatedPercent),
      updates,
      otaAutoChainPlannedUpdates(),
      // Mentra Live 2 runs its system, then its app, beside the BES.
      currentOtaModelProfile() === "live2_sw5100" ? ["mtk", "apk", "bes"] : PART_ORDER,
    )
    return {
      displayState,
      errorMsg: this.errorMsg,
      errorCopyKey: this.errorCopyKey,
      // Keep Continue disabled while the expected BES reboot is still in flight.
      continueButtonDisabled: this.continueButtonDisabled || this.besRestartRecovery === "awaiting",
      connected,
      // Copies: the snapshot must not hand callers mutable references into the store.
      otaStatus: otaStatus ? {...otaStatus} : null,
      otaProgress: otaProgress ? {...otaProgress} : null,
      mtkInstallStallSimulatedPercent: this.mtkSimulatedPercent,
      isVersionChange: this.versionChangeSession,
      versionChangeConverged: this.versionChangeConverged,
      versionChangePhase: this.deriveVersionChangePhase(connected),
      hotspotPhase: this.hotspotPhase,
      hotspotArtifactPercent: this.hotspotArtifactPercent,
      hotspotArtifact: this.hotspotArtifact ? {...this.hotspotArtifact} : null,
      transport: this.observedTransport,
      // A failure the phone saw (a version that never came, a watchdog) ends the part underway.
      parts:
        displayState === "failed"
          ? parts.map((part) => (part.state === "active" ? settledPart(part.kind, "failed") : part))
          : parts,
    }
  }

  /**
   * True while the recovery worker owns the downgrade transaction (after the apk install
   * started, before convergence). During this window ASG is being uninstalled/reinstalled and
   * cannot answer the phone, so the coordinator must not ping, poll ota_query_status, or arm the
   * progress-stall watchdog — doing so drives the passive factory build and fails the session
   * before the target reconnects. Completion is exact-version convergence, detected separately.
   */
  private isInVersionChangeDetour(): boolean {
    return this.versionChangeSession && this.versionChangeInstallStarted && !this.versionChangeConverged
  }

  private otaStatusForAttempt(status: OtaStatus | null): OtaStatus | null {
    // A phone-run step owns this session: the glasses were never sent an ota_start.
    if (this.phoneStepStatus) return this.phoneStepStatus
    // A session the glasses opened for this attempt's ota_start is this install, whatever steps
    // they chose: they do the work, and a step the phone did not plan still ends the session.
    if (this.priorSessionId !== null && status?.sessionId && status.sessionId !== this.priorSessionId) return status
    const updates = this.preparedCheckResult?.updateInfo?.updates
    // Late terminal traffic from an unselected firmware step is not authority
    // for this checked install. Preserve the raw store for other observers.
    return status && status.status !== "idle" && updates && !updates.includes(status.stepType) ? null : status
  }

  private otaProgressForAttempt(progress: OtaProgress | null): OtaProgress | null {
    const updates = this.preparedCheckResult?.updateInfo?.updates
    return progress && updates && !updates.includes(progress.currentUpdate) ? null : progress
  }

  /** Downgrade-detour sub-phase for the progress narrative (see OtaInstallSnapshot). */
  private deriveVersionChangePhase(connected: boolean): "installing" | "restarting" | "verifying" | null {
    if (!this.versionChangeSession || this.versionChangeConverged) return null
    if (!this.versionChangeInstallStarted) return "installing"
    return !connected ? "restarting" : this.versionChangeReconnected ? "verifying" : "installing"
  }

  /**
   * Subscribe to install snapshot changes, deduped on the projected JSON.
   * Fires on glasses-store changes AND coordinator-internal state changes
   * (errorMsg / reconnect edge / continue lockout). Returns an unsubscribe.
   */
  onSnapshot(cb: (snapshot: OtaInstallSnapshot) => void): () => void {
    let last = JSON.stringify(this.snapshot())
    const check = () => {
      const snap = this.snapshot()
      const key = JSON.stringify(snap)
      if (key === last) return
      last = key
      cb(snap)
    }
    this.snapshotCheckers.add(check)
    const unsubscribeStore = useGlassesStore.subscribe(check)
    return () => {
      this.snapshotCheckers.delete(check)
      unsubscribeStore()
    }
  }

  // --- internal state plumbing ---

  private resetSessionState(): void {
    this.finishCompletion = null
    this.phoneStepStatus = null
    this.phoneLegs = null
    this.errorMsg = ""
    this.errorCopyKey = null
    this.versionChangeReconnected = false
    this.sawReconnectEdge = false
    this.continueButtonDisabled = false
    this.apkStepSeen = false
    this.prevConnected = false
    this.initialBuildNumber = null
    this.apkExpectedInSession = false
    this.apkCompletedViaBuildIncrease = false
    this.protocolProfile = null
    this.resetBesRestartAttempt()
    this.versionChangeSession = false
    this.versionChangeTarget = null
    this.versionChangeInstallStarted = false
    this.versionChangeConverged = false
    this.targetsReached = false
    this.priorSessionId = null
    this.clearLive2VersionCheck()
    this.versionChangeAfterReboot = false
    this.legacyApkSettleHold = false
    this.mtkSimulatedPercent = null
    this.lastRealMtkProgress = 0
    this.apkInstallPollInFlight = false
    this.hasFirstActivity = false
    this.hasFirstNonZeroProgress = false
    this.retryCount = 0
    this.globalTimeoutStarted = false
    this.prevDisplayState = null
    this.lastConnected = false
    this.lastOtaStatus = null
    this.lastOtaProgress = null
    this.lastBuildNumber = ""
    this.lastDisplayState = null
    this.lastStallSig = ""
    this.downloadStepKey = ""
    this.downloadByteHighWater = 0
    this.reactQueued = false
  }

  /** Begin a genuinely new command attempt only after native ownership has settled. */
  private prepareFreshOtaStartAttempt(): boolean {
    if (this.otaStartOwnership?.outcome === "pending") {
      console.error("[OTA_PROGRESS] refused fresh ota_start while native still owns the previous request")
      return false
    }
    this.otaStartOwnership = null
    this.reportAttemptId = `${Date.now()}-${++this.reportAttemptSequence}`
    this.downloadStepKey = ""
    this.downloadByteHighWater = 0
    this.hasFirstActivity = false
    this.hasFirstNonZeroProgress = false
    this.setApkCompletedViaBuildIncrease(false)
    return true
  }

  /** Reset only the reboot lifecycle that belongs to one install attempt. */
  private resetBesRestartAttempt(): void {
    this.besRestartExpected = false
    this.besRestartDisconnectObserved = false
    this.besRestartRecovery = null
  }

  /** Notify snapshot subscribers of a coordinator-internal state change. */
  private emitInternalChange(): void {
    for (const check of Array.from(this.snapshotCheckers)) check()
  }

  // Setters mirror the old setState calls: bail on identical values (React's
  // setState bailout), notify snapshot subscribers, and queue a reaction pass.
  private reportFailure(reason: OtaFailureReason, artifactFailure?: OtaArtifactFailure): void {
    const state = useGlassesStore.getState()
    void submitOtaFailureReport({
      attemptId: this.reportAttemptId,
      deviceRevision: otaDeviceSessionRevision(),
      reason,
      artifactFailure,
      transport: this.observedTransport,
      hotspotPhase: this.hotspotPhase,
      connected: isGlassesConnected(state.connection),
      wifiState: state.wifi.state,
      buildNumber: state.buildNumber,
      besFirmwareVersion: state.besFirmwareVersion,
      mtkFirmwareVersion: state.mtkFirmwareVersion,
      targetBesVersion: this.preparedCheckResult?.besVersion ?? null,
      targetRelease: this.preparedCheckResult?.releaseVersion ?? null,
      targetBuild: this.preparedCheckResult?.latestVersionInfo?.versionCode ?? null,
      updates: this.preparedCheckResult?.updates ?? [],
      retryCount: this.retryCount,
      sawReconnectEdge: this.sawReconnectEdge,
      besRestartExpected: this.besRestartExpected,
      besRestartDisconnectObserved: this.besRestartDisconnectObserved,
      versionChangeInstallStarted: this.versionChangeInstallStarted,
      otaStatus: state.otaStatus,
      otaProgress: state.otaProgress,
    })
  }

  private setErrorMsg(next: string, failureReason?: OtaFailureReason, copyKey: string | null = null): void {
    if (this.errorMsg === next && this.errorCopyKey === copyKey) return
    this.errorMsg = next
    this.errorCopyKey = copyKey
    if (next && failureReason) this.reportFailure(failureReason)
    this.emitInternalChange()
    this.react()
  }

  /**
   * The update stopped making progress. Only Mentra Live's Wi-Fi update has the glasses download it
   * themselves, so only there can their internet be the cause; everywhere else the phone serves it.
   */
  private failStalled(reason: "download_stuck" | "progress_stalled"): void {
    const glassesDownload = this.selectedTransport === "wifi" && currentOtaModelProfile() !== "live2_sw5100"
    this.failWith(glassesDownload ? "ota:errorStalledGlassesInternet" : "ota:errorStalled", reason)
  }

  private failWith(copyKey: string, reason: OtaFailureReason): void {
    this.setErrorMsg(OTA_ERROR_ENGLISH_COPY[copyKey], reason, copyKey)
  }

  private setSawReconnectEdge(next: boolean): void {
    if (this.sawReconnectEdge === next) return
    this.sawReconnectEdge = next
    this.emitInternalChange()
    this.react()
  }

  private setContinueButtonDisabled(next: boolean): void {
    if (this.continueButtonDisabled === next) return
    this.continueButtonDisabled = next
    this.emitInternalChange()
    this.react()
  }

  private setApkCompletedViaBuildIncrease(next: boolean): void {
    if (this.apkCompletedViaBuildIncrease === next) return
    this.apkCompletedViaBuildIncrease = next
    this.emitInternalChange()
    this.react()
  }

  private setLegacyApkSettleHold(next: boolean): void {
    if (this.legacyApkSettleHold === next) return
    this.legacyApkSettleHold = next
    this.emitInternalChange()
    this.react()
  }

  /** Display-only (WP 8C-e): notifies snapshot subscribers but never queues a reaction pass. */
  private setMtkSimulatedPercent(next: number | null): void {
    if (this.mtkSimulatedPercent === next) return
    this.mtkSimulatedPercent = next
    this.emitInternalChange()
  }

  /** Legacy/unified policy is selected once, matching the old sticky route choice. */
  private isLegacySessionShapeNow(): boolean {
    if (this.protocolProfile) return this.protocolProfile === "legacy"
    const state = useGlassesStore.getState()
    const selected = selectOtaProtocolProfile(
      state.otaStatus,
      state.otaProgress,
      protocolBuildNumber(this.initialBuildNumber || state.buildNumber),
    )
    if (selected) {
      this.protocolProfile = selected
      console.log(`[OTA_PROGRESS] protocol profile selected: ${selected}`)
      return selected === "legacy"
    }
    return isLegacyShapedOtaSession(state.otaStatus, state.otaProgress, protocolBuildNumber(state.buildNumber))
  }

  private react(): void {
    if (!this.attached) return
    if (this.reacting) {
      this.reactQueued = true
      return
    }
    this.reacting = true
    try {
      do {
        this.reactQueued = false
        this.runPass(false)
      } while (this.reactQueued)
    } finally {
      this.reacting = false
    }
  }

  /**
   * One reaction pass = one render + its changed-dep effects of the old
   * component, in the old declaration order.
   */
  private runPass(isMount: boolean): void {
    const state = useGlassesStore.getState()
    const connected = isGlassesConnected(state.connection)
    const otaStatus = this.otaStatusForAttempt(state.otaStatus)
    const otaProgress = this.otaProgressForAttempt(state.otaProgress)
    const buildNumber = state.buildNumber

    const connectedChanged = isMount || connected !== this.lastConnected
    const otaStatusChanged = isMount || otaStatus !== this.lastOtaStatus
    const otaProgressChanged = isMount || otaProgress !== this.lastOtaProgress
    const buildNumberChanged = isMount || buildNumber !== this.lastBuildNumber

    // Session-start build capture (legacy build-number APK completion, WP 8C-c) —
    // mirrors the legacy screen capturing initialBuildNumber on its first truthy value,
    // marked for APK only when the selected update sequence includes an apk step.
    if (!this.initialBuildNumber && buildNumber) {
      this.initialBuildNumber = buildNumber
      this.apkExpectedInSession = !!state.otaUpdateAvailable?.updates?.includes("apk")
    }

    // Legacy pre-derivation compat (WP 8C): must run BEFORE deriveDisplayState so a
    // legacy apk install "complete" is held by the settle window in the same pass it
    // lands (never leaking a premature terminal pass to the watchdog blocks below).
    if (otaStatusChanged) {
      this.handleLegacyInstallCompleteEdge(otaStatus)
    }

    const legacySession = this.isLegacySessionShapeNow()

    this.runVersionChangeAfterRebootPass(otaStatus)

    if (!this.isInVersionChangeDetour() && this.isBesRestartExpected(otaStatus, otaProgress, legacySession)) {
      this.besRestartExpected = true
    }

    // Port the legacy route's actual reboot invariant before deriving display
    // state, so reconnecting with stale BES in_progress@100 never renders updating.
    if (connectedChanged && !connected && this.besRestartExpected && this.besRestartRecovery === null) {
      this.besRestartDisconnectObserved = true
      this.besRestartRecovery = "awaiting"
      console.log("[OTA_PROGRESS] BES restart disconnect observed — awaiting reconnect verification")
    }
    if (this.besRestartRecovery === "awaiting" && connected) this.completeBesRestartRecovery()

    // After a Live 2 system update the glasses send version_info in parts: the reconnect edge can
    // run before the new system build lands (300 ms later on 2026-12-09), so check on every change.
    this.settleLive2VersionCheck()

    // Derived UI state — the glasses data IS the source of truth.
    const displayState = deriveDisplayState({
      otaStatus,
      otaProgress,
      connected,
      errorMsg: this.errorMsg,
      sawReconnectEdge: this.sawReconnectEdge,
      legacyApkSettleHold: this.legacyApkSettleHold,
      apkCompletedViaBuildIncrease: this.apkCompletedViaBuildIncrease,
      besRestartRecovery: this.besRestartRecovery,
      versionChangeConverged: this.versionChangeConverged,
      targetsReached: this.targetsReached,
      versionUnverified: this.live2VersionUnverified(),
      versionChangeSession: this.versionChangeSession,
      versionChangeAfterReboot: this.versionChangeAfterReboot && this.isInVersionChangeDetour(),
    })
    if (otaStatusChanged && otaStatus?.status === "failed") this.reportFailure("device_failed")
    else if (otaProgressChanged && !otaStatus && otaProgress?.status === "FAILED") this.reportFailure("device_failed")

    // Once the last step installs, the glasses download nothing more: the Wi-Fi link goes before
    // that install restarts them, so nothing tries to bring it back across their reboot.
    if (otaStatusChanged && isLastStepInstalling(otaStatus) && hotspotOtaTransport.isServing()) {
      this.teardownHotspotTransport().catch((error) => console.warn("[OTA_PROGRESS] hotspot release failed", error))
    }

    const stallSig = buildProgressStalenessSignature(otaStatus, otaProgress, displayState)
    // Percent is a UI projection, not transfer liveness. Repeated status replies (including
    // older replies without bytes) must not keep a stalled download alive.
    const downloadKey =
      otaStatus?.phase === "download" ? `${otaStatus.sessionId}|${otaStatus.currentStep}|${otaStatus.stepType}` : ""
    if (downloadKey !== this.downloadStepKey) {
      this.downloadStepKey = downloadKey
      this.downloadByteHighWater = 0
    }
    const receivedBytes = otaStatus?.bytesDownloaded ?? 0
    const downloadAdvanced =
      downloadKey !== "" && Number.isSafeInteger(receivedBytes) && receivedBytes > this.downloadByteHighWater
    if (downloadAdvanced) this.downloadByteHighWater = receivedBytes
    const stallDuration = progressTimeoutDurationMs(otaStatus, otaProgress, legacySession)

    const displayStateChanged = isMount || displayState !== this.lastDisplayState
    const stallSigChanged = isMount || stallSig !== this.lastStallSig

    // Commit this pass's inputs BEFORE running the blocks so state written
    // mid-pass (which queues a follow-up pass) diffs against what this pass
    // already handled — like React committing the render before its effects.
    this.lastConnected = connected
    this.lastOtaStatus = otaStatus
    this.lastOtaProgress = otaProgress
    this.lastBuildNumber = buildNumber
    this.lastDisplayState = displayState
    this.lastStallSig = stallSig

    if (this.prevDisplayState !== displayState) {
      console.log(
        `[OTA_PROGRESS] displayState ${this.prevDisplayState ?? "<init>"} -> ${displayState}`,
        JSON.stringify({
          connected,
          sawReconnectEdge: this.sawReconnectEdge,
          errorMsg: this.errorMsg || null,
          otaStatus: otaStatus
            ? {
                stepType: otaStatus.stepType,
                phase: otaStatus.phase,
                status: otaStatus.status,
                step: `${otaStatus.currentStep}/${otaStatus.totalSteps}`,
                pct: otaStatus.overallPercent,
              }
            : null,
          otaProgress: otaProgress
            ? {
                currentUpdate: otaProgress.currentUpdate,
                stage: otaProgress.stage,
                status: otaProgress.status,
                progress: otaProgress.progress,
              }
            : null,
        }),
      )
      this.prevDisplayState = displayState
    }

    // APK-step latch (was the [otaStatus] effect above the timers).
    if (otaStatusChanged && otaStatus?.stepType === "apk") {
      this.apkStepSeen = true
    }

    // Legacy MTK completion side effect (WP 8C-a): old builds never send the
    // mtk_update_complete BLE event; their install FINISHED is the completion signal,
    // and the legacy screen marked MTK as updated this session right there.
    if (
      otaStatusChanged &&
      isLegacyShapedOtaStatus(otaStatus) &&
      otaStatus?.stepType === "mtk" &&
      otaStatus.phase === "install" &&
      otaStatus.status === "complete"
    ) {
      // Live 2's system is the phone's to run and verify (live2AsgUpdate); no ota_status reports it.
      if (currentOtaModelProfile() !== "live2_sw5100") {
        console.log("[OTA_PROGRESS] legacy mtk install complete — marking MTK updated this session")
        useGlassesStore.getState().setMtkUpdatedThisSession(true)
      }
    }

    // Version-change (downgrade) install started: once ASG reports the apk install
    // phase, the handoff to the recovery worker has happened. From here the phone
    // stops driving ota_start (see runConnectEdge) and waits for exact-version
    // convergence — the wipe means no resumable ASG session and no build increase.
    if (
      this.versionChangeSession &&
      !this.versionChangeInstallStarted &&
      // Only latch from a status that belongs to THIS session: an install/apk status is a
      // response to our own acknowledged ota_start, so a leftover from a prior session
      // sitting in the store at mount cannot prematurely enter the detour wait (which would
      // suppress ota_start and hang the fresh downgrade until the global timeout).
      this.otaStartOwnership?.outcome === "acknowledged" &&
      otaStatus?.stepType === "apk" &&
      otaStatus.phase === "install" &&
      // Only a live install arms the latch. A terminal failed status keeps stepType/phase
      // apk/install and stays in the store, so without this gate every later pass (any
      // unrelated store change) would re-arm the latch and the non-ownership block below
      // would release it again, flooding the log with paired enter/release lines.
      otaStatus.status === "in_progress"
    ) {
      console.log("[OTA_PROGRESS] version-change: apk install started — entering detour wait")
      this.versionChangeInstallStarted = true
      this.otaStartOwnership.versionChangeTarget = this.versionChangeTarget ?? undefined
      this.emitInternalChange()
    }

    // New ASG builds release only after a correlated recovery status query proves idle.
    // Keep legacy terminal codes compatible with older glasses. A status-unknown failure
    // deliberately retains the detour latch: silence is not permission to repeat an install.
    if (
      this.versionChangeInstallStarted &&
      !this.versionChangeConverged &&
      otaStatus?.status === "failed" &&
      (otaStatus.error === "downgrade_not_owned" ||
        otaStatus.error === "downgrade_handoff_refused" ||
        otaStatus.error === "downgrade_handoff_failed" ||
        otaStatus.error === "downgrade_transaction_stalled" ||
        // Before the post-reboot handoff any failure (a firmware step's included) means no
        // transaction owns the detour; only the unknown status keeps waiting.
        (this.versionChangeAfterReboot && otaStatus.error !== "downgrade_status_unknown"))
    ) {
      console.log(
        `[OTA_PROGRESS] version-change: no transaction owns the detour (${otaStatus.error}) — releasing latch`,
      )
      this.versionChangeInstallStarted = false
      this.emitInternalChange()
    }

    // Version-change convergence: the reconnected glasses report the pinned target. This is
    // the ONLY completion signal for a downgrade (lower build, no increase, wiped session).
    // A build above the pin but below the one the session started from also converges: an
    // older service app can update itself over Wi-Fi seconds after the pin starts.
    if (
      this.versionChangeSession &&
      this.versionChangeInstallStarted &&
      !this.versionChangeConverged &&
      this.versionChangeTarget !== null &&
      buildNumberChanged &&
      buildNumber
    ) {
      const currentBuild = Number.parseInt(buildNumber, 10)
      const startBuild = Number.parseInt(this.initialBuildNumber ?? "", 10)
      const reached =
        currentBuild === this.versionChangeTarget ||
        (currentBuild > this.versionChangeTarget && Number.isFinite(startBuild) && currentBuild < startBuild)
      if (Number.isFinite(currentBuild) && reached) {
        console.log(`[OTA_PROGRESS] version-change converged: glasses report target ${currentBuild}, completing`)
        this.clearPerStepTimers()
        this.clearGlobalTimeout()
        this.apkStepSeen = true
        this.setErrorMsg("")
        this.versionChangeConverged = true
        this.emitInternalChange()
        // Derivation ran before convergence. Queue the complete-state pass so
        // transport cleanup happens even when no subsequent store event arrives.
        this.react()
      }
    }

    // Legacy APK completion by build-number increase (WP 8C-c): old builds reboot into
    // the new build without a reliable explicit reconnect status; the fresh version_info
    // build number is the completion signal (ported from progress-legacy.tsx, which
    // completed from installing-with-apk and from starting/failed).
    if (
      buildNumberChanged &&
      !this.apkCompletedViaBuildIncrease &&
      this.apkExpectedInSession &&
      legacySession &&
      this.initialBuildNumber
    ) {
      const currentBuild = Number.parseInt(buildNumber, 10)
      const initialBuild = Number.parseInt(this.initialBuildNumber, 10)
      const increased = Number.isFinite(currentBuild) && Number.isFinite(initialBuild) && currentBuild > initialBuild
      const apkStepCurrent = otaStatus?.stepType === "apk" || otaProgress?.currentUpdate === "apk"
      const detectable =
        displayState === "starting" || displayState === "failed" || (displayState === "updating" && apkStepCurrent)
      if (increased && detectable) {
        console.log(
          `[OTA_PROGRESS] legacy apk complete via build-number increase (${initialBuild} -> ${currentBuild}), completing session`,
        )
        this.clearPerStepTimers()
        this.clearLegacyApkSettleTimer()
        this.setLegacyApkSettleHold(false)
        this.apkStepSeen = true
        this.setErrorMsg("")
        this.setApkCompletedViaBuildIncrease(true)
      }
    }

    // Cancel the query-reply fallback as soon as the glasses reply with a useful
    // status (in_progress / step_complete / complete / failed) or any progress
    // event. An "idle" ota_status means glasses have no active session, so we
    // must keep the fallback armed and let it retry ota_start.
    if (otaStatusChanged || otaProgressChanged) {
      if (this.queryReplyTimeout && hasRecoveringOtaReply(otaStatus, otaProgress)) {
        this.clearQueryReplyTimeout()
      }
    }

    /**
     * Connect-edge — the only place that decides to send ota_start /
     * ota_query_status and flips sawReconnectEdge
     * on the false -> true transition that signals the BES reboot completed.
     */
    if (connectedChanged) {
      this.runConnectEdge(connected)
    }

    if (displayStateChanged && isTerminalForWatchdog(displayState)) {
      this.clearGlobalTimeout()
    }

    if (isMount) {
      GlobalEventEmitter.on("ota_start_ack", this.handleAck)
      GlobalEventEmitter.on("mtk_update_complete", this.handleMtkComplete)
      GlobalEventEmitter.on("glasses_session_changed", this.handleGlassesSessionChanged)
    }

    // Ping keepalive while an OTA is actively running (legacy sessions pinged on the
    // padded interval — old builds slept less eagerly and pings are costlier for them).
    if (connectedChanged || displayStateChanged) {
      this.clearPingInterval()
      const active =
        connected && (displayState === "starting" || displayState === "updating") && !this.isInVersionChangeDetour()
      if (active) {
        void BluetoothSdk.ping().catch(() => {})
        const pingIntervalMs = legacySession ? LEGACY_PING_INTERVAL_MS : PING_INTERVAL_MS
        this.pingInterval = setInterval(() => {
          void BluetoothSdk.ping().catch(() => {})
          this.maybePollApkInstallStatus()
        }, pingIntervalMs)
      }
    }

    // The BES holds the BLE link while recovery swaps the service app, so a pin that starts
    // after the phone's reconnect gets no connect edge, and one too old to announce a session
    // change is never asked for its version. Ask while the detour waits on a live link; the
    // reply converges it like any other version_info.
    const askVersion = connected && this.isInVersionChangeDetour()
    if (askVersion && !this.detourVersionPoll) {
      this.detourVersionPoll = setInterval(() => {
        void BluetoothSdk.requestVersionInfo().catch(() => {})
      }, VERSION_CHANGE_VERSION_POLL_MS)
    } else if (!askVersion) {
      this.clearDetourVersionPoll()
    }

    // Any glasses activity proves the logical ota_start was accepted. An idle reply does not:
    // a hotspot start still joining has sent the glasses nothing yet.
    if ((otaStatusChanged || otaProgressChanged) && hasRecoveringOtaReply(otaStatus, otaProgress)) {
      this.onFirstActivity()
    }

    // The stuck-at-zero watchdog clears only on real byte or percent progress.
    // Without this distinction, an ota_status reply with stepPercent=0 would
    // disable the watchdog before any download had actually started, hiding
    // wedged downloads from the user.
    if (otaStatusChanged || otaProgressChanged) {
      const stepPct = otaStatus?.stepPercent ?? 0
      const overallPct = otaStatus?.overallPercent ?? 0
      const legacyPct = otaProgress?.progress ?? 0
      if (downloadAdvanced || stepPct > 0 || overallPct > 0 || legacyPct > 0) {
        this.onFirstNonZeroProgress()
      }
    }

    // Progress stall watchdog — fails the update if glasses go silent mid-step.
    // Keyed on the staleness SIGNATURE string (not the object refs) so a store
    // update that doesn't change the signature keeps the same timer running
    // instead of forever re-extending the deadline.
    if (stallSigChanged || displayStateChanged || downloadAdvanced) {
      if (this.isInVersionChangeDetour()) {
        // Recovery worker owns the transaction; there are no progress events to stall on.
        this.clearProgressTimeout()
      } else if (displayState !== "starting" && displayState !== "updating") {
        this.clearProgressTimeout()
      } else if (!stallSig) {
        this.clearProgressTimeout()
      } else {
        this.armProgressTimeout(stallDuration)
      }
    }

    // Lockout on Continue button after BES restart to prevent accidental tap
    // (15s unified, 35s for legacy-shaped sessions — WP 8C-f).
    if (displayStateChanged && displayState === "restarting") {
      this.clearContinueLockoutTimer()
      this.clearRestartRecoveryTimeout()
      const lockoutMs = legacySession ? LEGACY_BES_CONTINUE_LOCKOUT_MS : BES_CONTINUE_LOCKOUT_MS
      const restartTimeoutMs = legacySession ? LEGACY_BES_RESTART_TIMEOUT_MS : BES_RESTART_TIMEOUT_MS
      this.setContinueButtonDisabled(true)
      this.continueLockoutTimer = setTimeout(() => {
        this.continueLockoutTimer = null
        this.setContinueButtonDisabled(false)
      }, lockoutMs)
      this.restartRecoveryTimeout = setTimeout(() => {
        this.restartRecoveryTimeout = null
        // A downgrade waits across its firmware reboot until the glasses report the pinned
        // build, however long the boot takes; the session timeout bounds it. The glasses
        // reconnected 2 min 9 s after the BES reboot into January's firmware, so a fixed
        // restart deadline failed downgrades that succeeded.
        if (this.versionChangeAfterReboot) return
        if (this.computeDisplayStateNow() !== "restarting") return
        console.log(`[OTA_PROGRESS] watchdog: glasses did not finish restarting in ${restartTimeoutMs}ms`)
        this.failWith("ota:errorRestartTimeout", "restart_timeout")
      }, restartTimeoutMs)
    } else if (displayStateChanged) {
      this.clearRestartRecoveryTimeout()
    }

    // Legacy MTK install stall simulation (WP 8C-e): display-only. The simulation
    // timers only ever touch the projected snapshot percent — they never feed back
    // into arbitration (no reaction pass, no watchdog resets).
    if (otaProgressChanged) {
      this.runMtkStallSimulationPass(otaProgress, legacySession)
    }

    // Clear the selected update once this session reaches any terminal UI state.
    // Catches paths the MantleManager ota_status listener misses — notably BES success
    // (which terminates as `step_complete`, not `complete`) and APK build-number fallback
    // completions (which never produce a `complete` ota_status).
    if (
      displayStateChanged &&
      (displayState === "complete" || displayState === "restarting" || displayState === "failed")
    ) {
      if (displayState === "failed") {
        this.clearPerStepTimers()
      }
      useGlassesStore.getState().setOtaUpdateAvailable(null)
      if (displayState === "complete" || displayState === "failed") {
        void this.teardownHotspotTransport()
      }
    }
  }

  /**
   * Reconnect arbitration shared by the physical BLE connect edge and the
   * glasses_session_changed signal. The latter exists because the BES keeps the BLE
   * link alive across asg_client restarts (APK OTA): no physical edge ever fires, so
   * the changed process session id is the only reconnect signal the coordinator gets
   * (incident rep_01KY6BJ0B7A4RBMQ7VN39KAE5E). Always returns true (the caller's
   * edge handling is complete).
   */
  private runReconnectArbitration(label: string): boolean {
    if (this.isInVersionChangeDetour()) this.versionChangeReconnected = true
    console.log(`[OTA_PROGRESS] ${label}: false->true, flipping sawReconnectEdge=true`)
    // A physical reconnect passed through the disconnect branch first, which cleared
    // these timers; a session-change edge never disconnects, so a fallback armed by an
    // earlier mount/query could otherwise fire alongside the arbitration below and send
    // a duplicate ota_start. Clearing here is a no-op on the physical path.
    this.clearQueryReplyTimeout()
    this.setSawReconnectEdge(true)

    // Both a physical reconnect and an ASG session change can enter here while
    // the recovery worker installs the pinned downgrade. Idle is expected after
    // its restart; query/fallback must not re-drive the old hotspot endpoint.
    if (this.isInVersionChangeDetour() || this.versionChangeConverged) {
      console.log(`[OTA_PROGRESS] ${label}: reconnect during version-change detour — no query (expected)`)
      return true
    }

    if (this.besRestartDisconnectObserved) {
      console.log(`[OTA_PROGRESS] ${label}: BES reboot reconnect observed — no ota_query_status`)
      this.completeBesRestartRecovery()
      return true
    }

    // The phone runs this step, and reads the glasses again itself after a reconnect.
    if (this.phoneStepStatus) {
      console.log(`[OTA_PROGRESS] ${label}: reconnect during a phone-run step — no query`)
      return true
    }

    // Legacy apk settle window (WP 8C): the glasses restarting into the new build is
    // the EXPECTED reconnect here — the legacy screen took no action on it. Skip the
    // query/fallback; the settle timer (or the build-number increase) completes.
    if (this.legacyApkSettleHold) {
      console.log(`[OTA_PROGRESS] ${label}: reconnect during legacy apk settle hold — no query`)
      return true
    }

    console.log(`[OTA_PROGRESS] ${label}: reconnected, sending ota_query_status`)
    this.maybeStartGlobalTimeout()
    if (this.otaStartOwnership?.outcome === "pending") {
      void this.sendOtaStartWithWatchdogs()
    }
    void BluetoothSdk.queryOtaStatus().catch(() => {})
    this.armQueryReplyFallback("reconnect")
    return true
  }

  private runConnectEdge(connected: boolean): void {
    const prev = this.prevConnected
    this.prevConnected = connected

    if (!connected) {
      console.log("[OTA_PROGRESS] connect-edge: disconnected")
      // Also drop pending query/retry sends: firing ota_start into a dead link
      // can only produce a false "failed" state. Reconnect arbitration first
      // queries durable status and re-arms the one permitted fallback.
      this.clearQueryReplyTimeout()
      this.clearRetryTimeout()
      return
    }

    const becameConnected = prev === false && connected === true
    if (becameConnected && this.runReconnectArbitration("connect-edge")) {
      return
    }

    // Version-change detour: after the install started, EVERY reconnect is expected
    // (the passive factory build, then the target). Do NOT send ota_start/query — the
    // factory build would treat the pin as a plain upgrade and start a redundant
    // download racing the recovery worker. Convergence (buildNumber === target) is
    // detected in the reaction pass; here we simply take no action.
    if (this.versionChangeSession && this.versionChangeInstallStarted) {
      console.log("[OTA_PROGRESS] connect-edge: reconnect during version-change detour — no query (expected)")
      return
    }

    const storeState = useGlassesStore.getState()
    const otaStatus = this.otaStatusForAttempt(storeState.otaStatus)
    const otaProgress = this.otaProgressForAttempt(storeState.otaProgress)

    // Initial mount (prev === current === true). If no session yet, kick off ota_start.
    // An idle ota_status has an empty sessionId; treat it as no session so ota_start
    // still begins an explicit install.
    const isIdleStatus = !!otaStatus && otaStatus.sessionId === ""
    const noSessionYet = (!otaStatus && !otaProgress) || isIdleStatus
    if (noSessionYet) {
      if (!isIdleStatus && this.otaStartOwnership?.outcome === "acknowledged") {
        console.log("[OTA_PROGRESS] initial mount, acknowledged session has no cached status — reconciling")
        this.maybeStartGlobalTimeout()
        void BluetoothSdk.queryOtaStatus().catch(() => {})
        this.armQueryReplyFallback("initial-mount")
        return
      }
      console.log(
        isIdleStatus
          ? "[OTA_PROGRESS] initial mount, idle status (no sessionId), sending ota_start"
          : "[OTA_PROGRESS] initial mount, no session in store, sending ota_start",
      )
      this.retryCount = 0
      if (isIdleStatus && this.otaStartOwnership?.outcome !== "pending" && !this.prepareFreshOtaStartAttempt()) {
        return
      }
      void this.sendOtaStartWithWatchdogs()
    } else {
      console.log("[OTA_PROGRESS] initial mount, session exists, sending ota_query_status")
      this.maybeStartGlobalTimeout()
      void BluetoothSdk.queryOtaStatus().catch(() => {})
      this.armQueryReplyFallback("initial-mount")
    }
  }

  // --- BLE OTA event listeners (engine GlobalEventEmitter, fed by OtaService) ---

  private readonly handleAck = (): void => {
    const ownership = this.otaStartOwnership
    if (!ownership || ownership.outcome === "rejected") return
    if (ownership.outcome === "acknowledged") return
    console.log("[OTA_PROGRESS] ota_start_ack received")
    ownership.outcome = "acknowledged"
    // The glasses open this install's session after the ack; what they reported before is not it.
    this.priorSessionId = useGlassesStore.getState().otaStatus?.sessionId ?? ""
    this.clearRetryTimeout()
    this.startAttemptDeadline(ownership)
  }

  /**
   * The asg process restarted while the BES kept the BLE link up (sid change observed
   * by the bridge): treat it exactly like a physical reconnect edge.
   */
  private readonly handleGlassesSessionChanged = (): void => {
    this.runReconnectArbitration("session-change")
  }

  /**
   * Live 2 only: after a system update the glasses reboot into a new image whose ASG may report
   * idle, or nothing, for the session it just finished. When this attempt included a system step
   * and the glasses now run its end_firmware (and the target BES, if any), the update is done.
   */
  /**
   * Live 2: hold a finished step out of "complete" until the glasses report its target version.
   * With `deadlineMs`, the deadline starts now; otherwise {@link armLive2VersionDeadline} starts it
   * (the phone BES step, once the glasses are back from the BES reboot).
   */
  private expectLive2Version(
    step: Live2VersionCheck["step"],
    target: string,
    reports: BesVersionAfterRestart,
    deadlineMs: number | null,
  ): void {
    this.clearLive2VersionCheck()
    this.live2VersionCheck = {step, target, timer: null, reports}
    if (deadlineMs !== null) this.armLive2VersionDeadline(deadlineMs)
    if (!this.settleLive2VersionCheck()) this.emitInternalChange()
  }

  private armLive2VersionDeadline(deadlineMs: number): void {
    const check = this.live2VersionCheck
    if (!check || check.timer) return
    check.timer = setTimeout(() => {
      check.timer = null
      if (this.live2VersionCheck !== check || this.settleLive2VersionCheck()) return
      this.clearLive2VersionCheck()
      const failure = besNotVerified(check.reports, check.target)
      console.warn(`[OTA_PROGRESS] Live 2 ${check.step} not verified: ${failure.message}`)
      this.setErrorMsg(failure.message, "device_failed", failure.copyKey)
    }, deadlineMs)
  }

  private reportedLive2Version(step: Live2VersionCheck["step"]): string {
    const state = useGlassesStore.getState()
    return step === "bes" ? (state.besFirmwareVersion ?? "") : ""
  }

  /**
   * Live 2: a step reported finished whose target version the glasses do not report yet. Read from
   * the glasses' reports on every derivation, so a "complete" never shows before the version does,
   * whatever order the store's subscribers run in. The pending check only adds the deadline.
   */
  private live2VersionUnverified(): boolean {
    if (this.live2VersionCheck) return true
    if (currentOtaModelProfile() !== "live2_sw5100") return false
    const checked = this.preparedCheckResult
    // The phone's own system and client steps finish only once the glasses run their version.
    const phoneBes = this.phoneStepStatus?.stepType === "bes" ? this.phoneStepStatus : null
    const finished = phoneBes?.status === "step_complete" || phoneBes?.status === "complete"
    return finished && this.reportedLive2Version("bes") !== checked?.besVersion
  }

  /** Ends the pending check once the glasses report its target; true when it did. */
  private settleLive2VersionCheck(): boolean {
    const check = this.live2VersionCheck
    if (!check) return false
    if (this.reportedLive2Version(check.step) !== check.target) return false
    console.log(`[OTA_PROGRESS] Live 2 ${check.step} update verified: glasses report ${check.target}`)
    this.clearLive2VersionCheck()
    this.emitInternalChange()
    return true
  }

  private clearLive2VersionCheck(): void {
    if (this.live2VersionCheck?.timer) clearTimeout(this.live2VersionCheck.timer)
    this.live2VersionCheck?.reports.stop()
    this.live2VersionCheck = null
  }

  private readonly handleMtkComplete = (): void => {
    console.log("[OTA_PROGRESS] mtk_update_complete received")
    this.clearProgressTimeout()
    this.onFirstActivity()
    this.onFirstNonZeroProgress()
    void BluetoothSdk.queryOtaStatus().catch(() => {})
    useGlassesStore.getState().setMtkUpdatedThisSession(true)
  }

  // --- legacy (< 37) compatibility, ported from progress-legacy.tsx (WP 8C) ---

  /**
   * Reacts to a NEW legacy-shaped install-phase "complete" (an old build's
   * `install FINISHED`). Two ports from the legacy screen:
   * - last-write-wins: completion arriving after a watchdog failure overrides it
   *   (the old screen completed from "failed" too);
   * - apk settle window: an apk install FINISHED observed in flight is held out of
   *   "complete" for LEGACY_APK_COMPLETION_SETTLE_MS so the ASG process restart
   *   settles (and fresh version_info lands) before the user can continue. From
   *   starting/failed (post-reboot explicit signal) completion is immediate.
   */
  private handleLegacyInstallCompleteEdge(otaStatus: OtaStatus | null): void {
    if (!isLegacyShapedOtaStatus(otaStatus) || otaStatus?.phase !== "install" || otaStatus.status !== "complete") {
      return
    }

    if (this.errorMsg) {
      console.log(
        "[OTA_PROGRESS] legacy install complete arrived after a failure — completing (legacy last-write-wins)",
      )
      this.setErrorMsg("")
      this.clearLegacyApkSettleTimer()
      this.setLegacyApkSettleHold(false)
      return
    }

    if (
      otaStatus.stepType === "apk" &&
      !this.apkCompletedViaBuildIncrease &&
      !this.legacyApkSettleHold &&
      this.legacyApkSettleTimer === null &&
      this.lastDisplayState === "updating"
    ) {
      console.log(
        `[OTA_PROGRESS] legacy apk install complete — holding complete for ${LEGACY_APK_COMPLETION_SETTLE_MS}ms settle window`,
      )
      this.setLegacyApkSettleHold(true)
      this.legacyApkSettleTimer = setTimeout(() => {
        this.legacyApkSettleTimer = null
        console.log("[OTA_PROGRESS] legacy apk settle window elapsed — releasing complete")
        this.setLegacyApkSettleHold(false)
      }, LEGACY_APK_COMPLETION_SETTLE_MS)
    }
  }

  private isBesRestartExpected(
    otaStatus: OtaStatus | null,
    otaProgress: OtaProgress | null,
    legacySession: boolean,
  ): boolean {
    const statusReadyToRestart =
      otaStatus?.stepType === "bes" &&
      otaStatus.phase === "install" &&
      (otaStatus.status === "step_complete" || otaStatus.status === "complete")
    const progressReadyToRestart =
      legacySession &&
      otaProgress?.currentUpdate === "bes" &&
      otaProgress.stage === "install" &&
      otaProgress.status === "FINISHED"

    // progress-legacy treated a BES disconnect during active installation as the
    // expected power cycle even when its terminal FINISHED event was lost. Keep
    // that fallback only for the sticky pre-37 profile selected when the flow began.
    const legacyInstallInProgress =
      legacySession &&
      ((otaStatus?.stepType === "bes" && otaStatus.phase === "install" && otaStatus.status === "in_progress") ||
        (otaProgress?.currentUpdate === "bes" &&
          otaProgress.stage === "install" &&
          (otaProgress.status === "STARTED" || otaProgress.status === "PROGRESS")))
    return statusReadyToRestart || progressReadyToRestart || legacyInstallInProgress
  }

  /**
   * Firmware pass of a downgrade whose glasses hand the pin off after the firmware reboot: note
   * the staging, then treat the firmware's completion as the handoff point. From there the detour
   * wait owns the reboot and reconnects, and completion is exact-version convergence.
   */
  private runVersionChangeAfterRebootPass(otaStatus: OtaStatus | null): void {
    if (!this.versionChangeSession || this.versionChangeInstallStarted) return
    if (this.otaStartOwnership?.outcome !== "acknowledged" || !otaStatus) return
    if (otaStatus.stepType === "apk" && otaStatus.phase === "download" && otaStatus.totalSteps > 1) {
      if (!this.versionChangeAfterReboot) {
        console.log("[OTA_PROGRESS] version-change: glasses stage the pin for after their firmware reboot")
        this.versionChangeAfterReboot = true
      }
      return
    }
    const firmwareDone =
      otaStatus.phase === "install" &&
      ((otaStatus.stepType === "bes" && (otaStatus.status === "step_complete" || otaStatus.status === "complete")) ||
        (otaStatus.stepType === "mtk" && otaStatus.status === "complete"))
    if (!this.versionChangeAfterReboot || !firmwareDone) return
    console.log("[OTA_PROGRESS] version-change: firmware done — entering detour wait across its reboot")
    this.versionChangeInstallStarted = true
    this.otaStartOwnership.versionChangeTarget = this.versionChangeTarget ?? undefined
    this.emitInternalChange()
  }

  /** Complete only after a protocol-authorized BES restart traverses disconnect -> reconnect. */
  private completeBesRestartRecovery(): void {
    if (!this.besRestartDisconnectObserved || this.besRestartRecovery !== "awaiting") return
    console.log("[OTA_PROGRESS] BES restart reconnected — completing by reboot edge")
    this.clearPerStepTimers()
    this.setErrorMsg("")
    this.besRestartRecovery = "complete"
    // A phone BES step completes on the reported version: version_info follows the reconnect.
    if (this.live2VersionCheck?.step === "bes") this.armLive2VersionDeadline(LIVE2_BES_VERIFY_MS)
    this.emitInternalChange()
  }

  /**
   * Legacy MTK install stall simulation (WP 8C-e), ported verbatim: the MTK system
   * install typically stalls around 49-50%. Every real event restarts stall detection;
   * after LEGACY_MTK_STALL_DETECT_MS of silence inside the [45, 55) zone, simulate +1%
   * every LEGACY_MTK_SIM_TICK_MS from max(stall+1, 51), capped at 60. Real progress
   * beyond the simulated value clears it. Display-only by construction: the timers call
   * only {@link setMtkSimulatedPercent}, which never queues a reaction pass.
   */
  private runMtkStallSimulationPass(otaProgress: OtaProgress | null, legacySession: boolean): void {
    const isLegacyMtkInstall =
      legacySession &&
      otaProgress?.currentUpdate === "mtk" &&
      otaProgress.stage === "install" &&
      (otaProgress.status === "STARTED" || otaProgress.status === "PROGRESS")

    if (!isLegacyMtkInstall) {
      this.clearMtkSimulationTimers()
      this.setMtkSimulatedPercent(null)
      return
    }

    const realProgress = otaProgress.progress ?? 0
    if (realProgress > 0 && realProgress !== this.lastRealMtkProgress) {
      this.lastRealMtkProgress = realProgress
      if (this.mtkSimulatedPercent !== null && realProgress > this.mtkSimulatedPercent) {
        this.setMtkSimulatedPercent(null)
      }
    }

    // A real event arrived: restart stall detection (and stop any running ticker).
    this.clearMtkSimulationTimers()
    const inStallZone =
      realProgress >= LEGACY_MTK_STALL_ZONE_MIN_PERCENT && realProgress < LEGACY_MTK_STALL_ZONE_MAX_PERCENT
    if (!inStallZone) return

    this.mtkStallDetectTimer = setTimeout(() => {
      this.mtkStallDetectTimer = null
      const stalledAt = this.lastRealMtkProgress
      const prev = this.mtkSimulatedPercent
      const target = Math.max(
        prev !== null ? Math.max(prev, stalledAt + 1) : stalledAt + 1,
        LEGACY_MTK_SIM_FLOOR_PERCENT,
      )
      console.log(
        `[OTA_PROGRESS] legacy mtk install stalled at ${stalledAt}%, simulating display progress from ${target}%`,
      )
      this.setMtkSimulatedPercent(target)
      this.mtkSimTickTimer = setInterval(() => {
        const current = this.mtkSimulatedPercent ?? stalledAt + 1
        const capped = Math.min(current + 1, LEGACY_MTK_SIM_CAP_PERCENT)
        this.setMtkSimulatedPercent(capped)
        if (capped >= LEGACY_MTK_SIM_CAP_PERCENT && this.mtkSimTickTimer) {
          clearInterval(this.mtkSimTickTimer)
          this.mtkSimTickTimer = null
        }
      }, LEGACY_MTK_SIM_TICK_MS)
    }, LEGACY_MTK_STALL_DETECT_MS)
  }

  // --- watchdogs / send path ---

  /**
   * Read the current derived display state from the store + internal state
   * synchronously — used inside setTimeout callbacks.
   */
  private computeDisplayStateNow(): DisplayState {
    const state = useGlassesStore.getState()
    return deriveDisplayState({
      otaStatus: this.otaStatusForAttempt(state.otaStatus),
      otaProgress: this.otaProgressForAttempt(state.otaProgress),
      connected: isGlassesConnected(state.connection),
      errorMsg: this.errorMsg,
      sawReconnectEdge: this.sawReconnectEdge,
      legacyApkSettleHold: this.legacyApkSettleHold,
      apkCompletedViaBuildIncrease: this.apkCompletedViaBuildIncrease,
      besRestartRecovery: this.besRestartRecovery,
      versionChangeConverged: this.versionChangeConverged,
      targetsReached: this.targetsReached,
      versionUnverified: this.live2VersionUnverified(),
      versionChangeSession: this.versionChangeSession,
      versionChangeAfterReboot: this.versionChangeAfterReboot && this.isInVersionChangeDetour(),
    })
  }

  /**
   * During an APK install the package installer kills and restarts the glasses
   * process, and the new process's completion push can lose its startup race
   * against the UART transport (incident rep_01KY31HEMTSBSMK8DVMNXJ5XGG: the
   * phone sat on a stale "install in_progress 0%" until the stall watchdog
   * failed a successful update). The persisted session on the glasses always
   * knows the truth, so poll ota_query_status on the keepalive tick while an
   * apk step sits in its install phase — the reply either confirms progress or
   * delivers the missed completion. Gated to the apk install phase so a stray
   * idle reply can't disturb an active download; legacy (< 37) builds ignore
   * the query, which is harmless.
   *
   * The native query pends up to 15s and rejects a concurrent call with
   * request_in_flight — longer than the 10s tick — so exactly one poll is kept
   * in flight (the glasses being slow to answer IS the silent-restart window
   * this poll exists for) and rejections are swallowed: the next tick retries.
   */
  private maybePollApkInstallStatus(): void {
    if (this.isInVersionChangeDetour()) return
    if (this.apkInstallPollInFlight) return
    const s = useGlassesStore.getState().otaStatus
    if (s?.stepType === "apk" && s.phase === "install" && s.status === "in_progress") {
      this.apkInstallPollInFlight = true
      void BluetoothSdk.queryOtaStatus()
        .catch(() => {})
        .finally(() => {
          this.apkInstallPollInFlight = false
        })
    }
  }

  /**
   * "Glasses are talking to us" — suppresses retry if the native request later rejects.
   * Important: this does NOT clear the stuck-at-zero watchdog; that one fires
   * on real byte/percent progress (see {@link onFirstNonZeroProgress}).
   */
  private onFirstActivity(): void {
    if (this.hasFirstActivity) return
    this.hasFirstActivity = true
    if (this.otaStartOwnership?.outcome === "pending") {
      this.otaStartOwnership.outcome = "acknowledged"
    }
    this.clearRetryTimeout()
    if (this.otaStartOwnership) this.startAttemptDeadline(this.otaStartOwnership)
  }

  /**
   * "Real download progress arrived" — clears the stuck-at-zero watchdog. We
   * require advancing bytes or non-zero percent, so an ordinary status reply
   * cannot disable the watchdog that catches a wedged download.
   */
  private onFirstNonZeroProgress(): void {
    if (this.hasFirstNonZeroProgress) return
    this.hasFirstNonZeroProgress = true
    this.clearStuckTimeout()
  }

  /** Starts this attempt's session cap once, when the device starts updating. */
  private startAttemptDeadline(ownership: OtaStartOwnership): void {
    if (ownership.deadlineAt !== null || this.otaStartOwnership !== ownership) return
    ownership.deadlineAt =
      Date.now() +
      (this.versionChangeSession || this.isLegacySessionShapeNow()
        ? LEGACY_GLOBAL_OTA_TIMEOUT_MS
        : GLOBAL_OTA_TIMEOUT_MS)
    this.clearGlobalTimeout()
    this.maybeStartGlobalTimeout()
  }

  private maybeStartGlobalTimeout(): void {
    if (this.globalTimeoutStarted) return
    // An attempt whose device has not started yet has no cap: startAttemptDeadline arms it.
    if (this.otaStartOwnership && this.otaStartOwnership.deadlineAt === null) return
    this.globalTimeoutStarted = true
    // Legacy-shape check happens once, when the session cap is armed at the first
    // ota_start send (WP 8C-b): old builds get the padded legacy cap for the whole
    // session; a session that starts unified keeps the unified cap.
    const globalTimeoutMs =
      this.versionChangeSession || this.isLegacySessionShapeNow() ? LEGACY_GLOBAL_OTA_TIMEOUT_MS : GLOBAL_OTA_TIMEOUT_MS
    this.globalTimeout = setTimeout(
      () => {
        this.globalTimeout = null
        this.globalTimeoutStarted = false
        if (isTerminalForWatchdog(this.computeDisplayStateNow())) return
        console.log("[OTA_PROGRESS] watchdog: global timeout fired, failing session")
        this.clearPerStepTimers()
        // Legacy parity: the old screen's global-timeout handler also killed the apk
        // completion timer and the MTK stall simulation (the flags/percent stay put —
        // errorMsg outranks them in the projection, and retry()/last-write-wins reset them).
        this.clearLegacyApkSettleTimer()
        this.clearMtkSimulationTimers()
        this.failWith("ota:errorTimedOut", "session_timeout")
      },
      Math.max(0, (this.otaStartOwnership?.deadlineAt ?? Date.now() + globalTimeoutMs) - Date.now()),
    )
  }

  private armStuckWatchdogOnly(): void {
    this.clearStuckTimeout()

    // Durations resolved at arm time (WP 8C-b): legacy-shaped sessions get the
    // padded values progress-legacy.tsx used for old (< 37) builds.
    const legacySession = this.isLegacySessionShapeNow()
    const stuckTimeoutMs = legacySession ? LEGACY_DOWNLOAD_STUCK_TIMEOUT_MS : DOWNLOAD_STUCK_TIMEOUT_MS

    this.stuckTimeout = setTimeout(() => {
      this.stuckTimeout = null
      const d = this.computeDisplayStateNow()
      const state = useGlassesStore.getState()
      if (d !== "starting" && !(d === "updating" && state.otaStatus?.phase === "download")) {
        return
      }
      const pct = latestPercentForStuck(state.otaStatus, state.otaProgress)
      if (pct !== 0) return
      console.log(`[OTA_PROGRESS] watchdog: stuck at 0% for ${stuckTimeoutMs}ms, failing`)
      this.clearRetryTimeout()
      this.failStalled("download_stuck")
    }, stuckTimeoutMs)
  }

  /** Arm the 0%-stuck watchdog only when this logical session has none. */
  private maybeArmStuckWatchdog(): void {
    if (this.stuckTimeout || this.hasFirstNonZeroProgress) return
    this.armStuckWatchdogOnly()
  }

  /**
   * Live 2 BES over phone BLE (phoneBesBleOta), when the update has nothing else for the glasses.
   * Its progress stands in for the glasses' ota_status, so the BES reboot handling (step_complete, disconnect, reconnect) completes the
   * session as for a glasses-side BES. Success is then checked against the version the glasses
   * report after the reboot.
   */
  private async performPhoneBesStep(ownership: OtaStartOwnership, isCurrentAttempt: () => boolean): Promise<void> {
    const checked = this.preparedCheckResult
    if (!checked) return
    const target = checked.besVersion
    // The 0% watchdog listens for the glasses' download, which this step never starts.
    this.clearStuckTimeout()
    const publish = (status: OtaStatus) => {
      if (!isCurrentAttempt()) return
      this.phoneStepStatus = status
      this.onFirstActivity()
      if (status.stepPercent > 0) this.onFirstNonZeroProgress()
      this.emitInternalChange()
      this.react()
    }
    // From before the Apply, so the restart's link loss is seen.
    const reports = watchBesVersionAfterRestart()
    try {
      // Success is the glasses reporting this exact version, so there is no update without one.
      if (!target) throw new Error("The update has no BES version to install")
      console.log(`[OTA_PROGRESS] Live 2 BES ${target} over phone BLE; no ota_start to the glasses`)
      await installBesOverPhoneBle(checked, publish)
    } catch (err) {
      reports.stop()
      console.warn("[OTA_PROGRESS] phone BLE BES step failed", err)
      if (!isCurrentAttempt()) return
      ownership.outcome = "rejected"
      const message = err instanceof Error ? err.message : String(err)
      const current = this.phoneStepStatus
      this.phoneStepStatus = {
        sessionId: PHONE_BES_SESSION_ID,
        totalSteps: current?.totalSteps ?? 1,
        currentStep: current?.currentStep ?? 1,
        stepType: "bes",
        phase: current?.phase ?? "download",
        stepPercent: current?.stepPercent ?? 0,
        overallPercent: current?.overallPercent ?? 0,
        status: "failed",
        error: message,
      }
      if (this.attached) this.setErrorMsg(message, "device_failed")
      return
    }
    if (!isCurrentAttempt()) {
      reports.stop()
      return
    }
    ownership.outcome = "acknowledged"
    this.clearRetryTimeout()
    // The BES can drop the link before its Apply reply lands: the step_complete then arrived
    // after the disconnect edge, so record the reboot the edge would have.
    if (!isGlassesConnected(useGlassesStore.getState().connection) && this.besRestartRecovery === null) {
      this.besRestartExpected = true
      this.besRestartDisconnectObserved = true
      this.besRestartRecovery = "awaiting"
      this.emitInternalChange()
    }
    // After the reboot, the glasses must report the BES version this session installed. The
    // deadline starts at the reconnect; a reboot that never reconnects is the restart watchdog's.
    this.expectLive2Version("bes", target, reports, null)
    if (this.besRestartRecovery === "complete") this.armLive2VersionDeadline(LIVE2_BES_VERIFY_MS)
    this.react()
  }

  /** Start the Live 2 legs; the BES one, if any, starts at once. */
  private startPhoneLegs(ownership: OtaStartOwnership, isCurrentAttempt: () => boolean): Promise<void> | null {
    const checked = this.preparedCheckResult
    if (!checked) return null
    // A retry after the BES leg took finds the BES already there and leaves it alone.
    const hasBes =
      routesBesOverPhoneBle(checked) && useGlassesStore.getState().besFirmwareVersion !== checked.besVersion
    const legs: PhoneLegs = {
      bes: null,
      hasBes,
      besDone: !hasBes,
      asg: null,
      asgType: checked.updates.includes("mtk") ? "mtk" : "apk",
      failed: false,
      failedLeg: null,
    }
    this.phoneLegs = legs
    // The 0% watchdog listens for the glasses' ota_status download, which no leg sends.
    this.clearStuckTimeout()
    if (!hasBes) return null
    return this.runBesLeg(legs, ownership, isCurrentAttempt)
  }

  /**
   * The BES leg beside a system or client update: burn it over the phone's BLE, then wait for the
   * glasses to report its version once it restarts. Its restart drops the Bluetooth link the
   * other leg asks through; that leg reads the glasses again and carries on.
   */
  private async runBesLeg(legs: PhoneLegs, ownership: OtaStartOwnership, isCurrentAttempt: () => boolean) {
    const checked = this.preparedCheckResult
    const target = checked?.besVersion
    // From before the Apply, so the restart's link loss is seen.
    const reports = watchBesVersionAfterRestart()
    try {
      if (!checked || !target) throw new Error("The update has no BES version to install")
      console.log(`[OTA_PROGRESS] Live 2 BES ${target} over phone BLE, beside the glasses' update`)
      await installBesOverPhoneBle(checked, (status) => {
        legs.bes = status
        this.publishPhoneLegs(legs, isCurrentAttempt)
      })
      if (!isCurrentAttempt() || legs.failed) return
      await this.waitForBesVersion(target, reports, isCurrentAttempt)
      if (!isCurrentAttempt() || legs.failed) return
      console.log(`[OTA_PROGRESS] Live 2 BES update verified: glasses report ${target}`)
      legs.besDone = true
      this.publishPhoneLegs(legs, isCurrentAttempt)
    } catch (err) {
      console.warn("[OTA_PROGRESS] Live 2 BES leg failed", err)
      this.failPhoneLegs(legs, ownership, isCurrentAttempt, err, "bes")
    } finally {
      reports.stop()
    }
  }

  /** Resolves once the glasses report BES `target`; rejects when they don't in time. */
  private waitForBesVersion(
    target: string,
    reports: BesVersionAfterRestart,
    isCurrentAttempt: () => boolean,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const settle = (done: () => void) => {
        clearTimeout(timer)
        unsubscribe()
        done()
      }
      const check = () => {
        if (!isCurrentAttempt()) settle(resolve)
        else if (useGlassesStore.getState().besFirmwareVersion === target) settle(resolve)
      }
      const timer = setTimeout(() => {
        settle(() => reject(besNotVerified(reports, target)))
      }, LIVE2_BES_LEG_VERIFY_MS)
      const unsubscribe = useGlassesStore.subscribe(check)
      check()
    })
  }

  /** Both legs as one status: the bar moves with either, and the step is the glasses' own. */
  private publishPhoneLegs(legs: PhoneLegs, isCurrentAttempt: () => boolean): void {
    if (!isCurrentAttempt() || legs.failed || this.phoneLegs !== legs) return
    const asg = legs.asg
    const percent = installPartsPercent(parallelInstallParts(legs, false))
    const status: OtaStatus = {
      sessionId: PHONE_ASG_SESSION_ID,
      totalSteps: 1,
      currentStep: 1,
      stepType: legs.asgType,
      phase: asg?.phase ?? "download",
      stepPercent: percent,
      overallPercent: percent,
      status: "in_progress",
      ...(asg?.bytesDownloaded !== undefined ? {bytesDownloaded: asg.bytesDownloaded} : {}),
    }
    this.phoneStepStatus = status
    this.onFirstActivity()
    if (percent > 0) this.onFirstNonZeroProgress()
    this.emitInternalChange()
    this.react()
  }

  /** A leg failed: the update fails with its reason, and the other leg stops asking. */
  private failPhoneLegs(
    legs: PhoneLegs,
    ownership: OtaStartOwnership,
    isCurrentAttempt: () => boolean,
    err: unknown,
    leg: "asg" | "bes",
  ): void {
    if (!isCurrentAttempt() || legs.failed) return
    legs.failed = true
    legs.failedLeg = leg
    ownership.outcome = "rejected"
    const message = err instanceof Error ? err.message : String(err)
    const current = this.phoneStepStatus
    this.phoneStepStatus = {
      sessionId: PHONE_ASG_SESSION_ID,
      totalSteps: 1,
      currentStep: 1,
      stepType: legs.asgType,
      phase: current?.phase ?? "download",
      stepPercent: current?.stepPercent ?? 0,
      overallPercent: current?.overallPercent ?? 0,
      status: "failed",
      error: message,
    }
    const copyKey = err instanceof OtaCopyError ? err.copyKey : null
    if (this.attached) this.setErrorMsg(message, "device_failed", copyKey)
    void this.teardownHotspotTransport().catch(() => {})
  }

  private reportPreparation(progress: HotspotOtaProgress, current: () => boolean): void {
    if (!current()) return
    this.hotspotPhase = progress.phase
    this.hotspotArtifact = progress.artifact ? {...progress.artifact} : null
    this.hotspotArtifactPercent =
      progress.artifact && progress.artifact.contentLength > 0 ? progress.artifact.artifactPercent : null
    this.emitInternalChange()
  }

  /**
   * Live 2's system or client over the glasses' update requests (live2AsgUpdate), beside the BES
   * leg started earlier, if any. The update finishes once the glasses run the step's version and
   * report the BES's.
   */
  private async performPhoneAsgStep(
    ownership: OtaStartOwnership,
    isCurrentAttempt: () => boolean,
    besLeg: Promise<void> | null,
  ): Promise<void> {
    const checked = this.preparedCheckResult
    const legs = this.phoneLegs
    if (!checked || !legs) return
    this.observedTransport = this.selectedTransport
    const running = () => isCurrentAttempt() && !legs.failed
    try {
      const first = planLive2AsgStep(checked)
      if (!first) throw new Error("The update has nothing for the glasses' client or system")
      // A system image includes a client. After its reboot the next step reads the actual
      // running version, skipping only an exact match for the pinned APK.
      const client = first.component === "system" ? planLive2AsgStep(checked, true) : null
      for (const step of client ? [first, client] : [first]) {
        legs.asgType = step.component === "system" ? "mtk" : "apk"
        console.log(`[OTA_PROGRESS] Live 2 ${step.component} ${step.version} over the update requests`)
        await runLive2AsgStep(step, {
          request: (type, body, timeoutMs, onProgress) =>
            glassesTransport().request("asg", type, body, {timeoutMs, onProgress}),
          prepare: async (mode) => {
            if (this.hotspotServing()) await this.teardownHotspotTransport()
            if (!running()) return
            const manifestUrl = await hotspotOtaTransport.prepare(
              checked,
              (progress) => this.reportPreparation(progress, running),
              undefined,
              mode,
            )
            if (!running()) return
            this.startAttemptDeadline(ownership)
            if (this.progressTimeout) this.armProgressTimeout(this.progressTimeoutMs)
            if (mode !== "factory-system" || !manifestUrl) return
            return `${manifestUrl.replace(/\/version\.json$/, "")}/artifacts/${step.sha256}`
          },
          sendRange: async (planned, offset, length, onProgress) => {
            await hotspotOtaTransport.waitForUpload(checked)
            if (!running()) return
            const path = hotspotOtaTransport.artifactPath(checked, planned.sha256)
            if (!path) throw new Error("The phone holds no copy of this update")
            await glassesTransport().sendFile(
              "asg",
              {
                path,
                name: planned.sha256,
                size: planned.size,
                sha256: planned.sha256,
                needsFastLink: true,
                offset,
                length,
              },
              (sent) => onProgress(sent),
            )
          },
          restartLink: async (component) => {
            // A watchdog already failed this update and took its link down: its reason stands.
            if (this.errorMsg) throw new Error(this.errorMsg)
            await hotspotOtaTransport.restartLink(checked, component)
            if (running() && this.progressTimeout) this.armProgressTimeout(this.progressTimeoutMs)
          },
          releaseSource: () => this.teardownHotspotTransport(),
          publish: (status) => {
            legs.asg = status
            this.publishPhoneLegs(legs, isCurrentAttempt)
          },
          isCurrent: running,
        })
        if (!running()) return
      }
    } catch (err) {
      console.warn("[OTA_PROGRESS] Live 2 update step failed", err)
      // A started BES write must finish and restart: the update ends with the BES leg, so nothing
      // (a retry, leaving the flow, an unpair) disturbs it. The BES leg never rejects.
      if (besLeg) console.log("[OTA_PROGRESS] Live 2 update step failed: waiting for the BES leg before failing")
      await besLeg
      this.failPhoneLegs(legs, ownership, isCurrentAttempt, err, "asg")
      return
    }
    await besLeg
    if (!running() || !legs.besDone) return
    ownership.outcome = "acknowledged"
    this.clearRetryTimeout()
    this.clearPerStepTimers()
    this.setErrorMsg("")
    this.targetsReached = true
    this.emitInternalChange()
    this.react()
  }

  private sendOtaStartWithWatchdogs(): Promise<void> {
    // INVARIANT BACKSTOP — not normal control flow. Every entry point that can drive the
    // glasses (connect-edge, query fallback, retry, mount) carries its own detour gate with the
    // right behavior for that site; this final check only exists so that a FUTURE entry point
    // that forgets its gate degrades to a refused send + loud log instead of a corrupted
    // transaction (an ota_start mid-detour starts a parallel install on the factory build and
    // can trigger a second handoff). If this ever fires, a missed site gate exists — fix it.
    if (this.isInVersionChangeDetour()) {
      console.error(
        "[OTA_PROGRESS] BACKSTOP: refused ota_start during a latched version-change detour — a caller is missing its detour gate",
      )
      return Promise.resolve()
    }
    const existingOwnership = this.otaStartOwnership
    if (existingOwnership?.outcome === "pending") {
      this.maybeStartGlobalTimeout()
      if (this.selectedTransport === "wifi" || this.hotspotServing()) this.maybeArmStuckWatchdog()
      console.log("[OTA_PROGRESS] ota_start already pending — adopting existing native request")
      return existingOwnership.promise
    }
    if (existingOwnership?.outcome === "acknowledged") {
      this.maybeStartGlobalTimeout()
      this.maybeArmStuckWatchdog()
      console.log("[OTA_PROGRESS] ota_start already acknowledged — refusing duplicate start")
      return Promise.resolve()
    }
    if (existingOwnership?.outcome === "rejected" && !this.prepareFreshOtaStartAttempt()) {
      return Promise.resolve()
    }
    // Capability is cleared on link loss before version_info returns. Preserve
    // hotspot selection for these paired glasses; the device boundary resets it.
    if (hotspotOtaVersionFor(currentOtaModelProfile(), useGlassesStore.getState().hotspotOtaVersion) === 1) {
      this.selectedTransport = "hotspot"
    }
    const ownership: OtaStartOwnership = {outcome: "pending", promise: Promise.resolve(), deadlineAt: null}
    this.otaStartOwnership = ownership
    if (this.selectedTransport === "wifi" || this.hotspotServing()) this.maybeArmStuckWatchdog()
    ownership.promise = this.performOtaStart(ownership)
    return ownership.promise
  }

  private async performOtaStart(ownership: OtaStartOwnership): Promise<void> {
    let nativeStartAttempted = false
    const deviceRevision = otaDeviceSessionRevision()
    const isCurrentAttempt = () => this.otaStartOwnership === ownership && deviceRevision === otaDeviceSessionRevision()
    try {
      if (!isPhoneOtaProfile(currentOtaModelProfile())) {
        throw new Error("OTA blocked: glasses identity is not Mentra Live")
      }
      const checked = this.preparedCheckResult
      const live2 = currentOtaModelProfile() === "live2_sw5100"
      // Live 2 BES goes over phone BLE only. Alone, it is the whole update.
      if (checked && routesBesOverPhoneBle(checked) && !checked.updates.some((u) => u === "mtk" || u === "apk")) {
        this.startAttemptDeadline(ownership)
        await this.performPhoneBesStep(ownership, isCurrentAttempt)
        return
      }
      // Beside a system or client update, the BES starts now and runs alongside it.
      let besLeg: Promise<void> | null = null
      if (live2 && checked) {
        besLeg = this.startPhoneLegs(ownership, isCurrentAttempt)
        if (besLeg) this.startAttemptDeadline(ownership)
      }
      const state = useGlassesStore.getState()
      // The glasses can't fetch a host's offline otaSource: only the hotspot serves its files.
      if (this.selectedTransport !== "hotspot" && getConfigValues().otaSource) {
        throw new Error("An update from this app's files goes over the glasses' hotspot only")
      }
      // The check before an install resolved the pin; a resumed install with nothing resolved fetches it.
      let otaVersionUrl =
        this.selectedTransport === "hotspot"
          ? null
          : (resolveOtaManifestUrl(state.otaVersionUrl, state.buildNumber) ??
            (await refreshOtaManifestUrl(state.otaVersionUrl, state.buildNumber)))
      if (!isCurrentAttempt()) return
      if (this.selectedTransport === "hotspot") {
        if (!this.hotspotServing()) {
          if (!this.preparedCheckResult) {
            const result = await checkCurrentGlassesForUpdate()
            if (!isCurrentAttempt()) return
            if (!result.hasCheckCompleted || !result.updateAvailable || !result.manifestBody) {
              throw new Error("No selected OTA check is available for hotspot staging")
            }
            this.preparedCheckResult = result
            // A downgrade revealed here gets the longer detour cap: the deadline starts below.
            this.initializeCheckedInstall(result.updateInfo)
          }
          if (!live2)
            await hotspotOtaTransport.prepare(
              this.preparedCheckResult,
              (progress) => this.reportPreparation(progress, isCurrentAttempt),
              (endpoint) => {
                // The glasses Wi-Fi link came back at another address (the ASG app replaced itself,
                // or the glasses rebooted) while no start was waiting for it: the glasses resume the
                // update from the manifest served there. The transport outlives this start attempt,
                // so the address goes to whichever attempt is current for these glasses.
                if (deviceRevision !== otaDeviceSessionRevision() || this.otaStartOwnership === null) return
                // The recovery worker owns a downgrade detour: an ota_start now would start a
                // parallel install under it, as retry() explains. The detour needs no link.
                if (this.isInVersionChangeDetour()) return
                console.log(`[OTA_PROGRESS] sending ota_start with the restored hotspot manifest URL: ${endpoint}`)
                void BluetoothSdk.startOtaUpdate(endpoint).catch((error) =>
                  console.warn("[OTA_PROGRESS] ota_start for the restored link failed", error),
                )
              },
            )
          if (!isCurrentAttempt()) return
          // React Native timers pause while the join prompt is up: count again from its answer.
          if (this.progressTimeout) this.armProgressTimeout(this.progressTimeoutMs)
        }
      }
      if (!isCurrentAttempt()) return
      // Live 2's client and system go through their update handlers, which the phone drives.
      if (live2) {
        if (!this.phoneLegs) this.startPhoneLegs(ownership, isCurrentAttempt)
        await this.performPhoneAsgStep(ownership, isCurrentAttempt, besLeg)
        return
      }
      // The phone's own preparation is done (the download has its own read timeout and resumes,
      // the join prompt is the person's): from here the glasses update, so the session cap runs.
      this.startAttemptDeadline(ownership)
      if (this.selectedTransport === "hotspot") {
        // The transport owns the address the glasses can reach. While the link is down (the
        // glasses rebooting), this waits for it to come back rather than send the old one.
        const served = this.preparedCheckResult
        if (!served) throw new Error("No selected OTA check is available for hotspot staging")
        const endpoint = await hotspotOtaTransport.endpoint(served, isCurrentAttempt)
        if (!isCurrentAttempt()) return
        if (!endpoint) throw new Error("The hotspot OTA transport is not serving this update")
        otaVersionUrl = endpoint
        this.maybeArmStuckWatchdog()
      }
      if (!isCurrentAttempt()) return
      if (!otaVersionUrl) {
        throw new Error("OTA is disabled because this build has no immutable manifest pin")
      }
      console.log(`[OTA_PROGRESS] sending ota_start with ${this.selectedTransport} manifest URL: ${otaVersionUrl}`)
      this.observedTransport = this.selectedTransport
      this.emitInternalChange()
      nativeStartAttempted = true
      await BluetoothSdk.startOtaUpdate(otaVersionUrl)
      if (!isCurrentAttempt()) return
      // The public SDK promise resolves only from ota_start_ack. Treat that
      // resolution as the acknowledgement even if the parallel event dispatch
      // reaches the coordinator later (or is dropped by a remount).
      this.handleAck()
    } catch (err) {
      console.warn("[OTA_PROGRESS] sendOtaStart threw", err)

      if (!isCurrentAttempt()) return

      if (this.selectedTransport === "hotspot" && !nativeStartAttempted) {
        ownership.outcome = "rejected"
        this.clearStuckTimeout()
        // A Wi-Fi Direct join failure was reported by the link itself, as for every feature.
        if (!isReportedWifiDirectJoinFailure(err)) {
          this.reportFailure("hotspot_preflight_failed", err instanceof OtaArtifactError ? err.failure : undefined)
        }
        // Unconfirmed cleanup stays with the transport, which retries it on the next attempt;
        // it must not leave the screen on "starting" without the error.
        try {
          await this.teardownHotspotTransport()
        } catch (cleanupError) {
          console.warn("[OTA_PROGRESS] hotspot cleanup failed", cleanupError)
        }
        if (!isCurrentAttempt()) return
        if (this.attached) {
          const copyKey = phoneOtaErrorCopyKey(err, Platform.OS)
          this.setErrorMsg(OTA_ERROR_ENGLISH_COPY[copyKey], undefined, copyKey)
        }
        return
      }

      // A received ota_status/legacy progress event, or the exact legacy APK
      // build-number proof, proves that this logical start was accepted. Its
      // application-level ack may be lost while the update continues; never
      // create another transaction or fail a live, restarting, or completed
      // session because that stale promise timed out.
      if (this.hasFirstActivity || this.apkCompletedViaBuildIncrease) {
        ownership.outcome = "acknowledged"
        console.log("[OTA_PROGRESS] ota_start rejection arrived after acceptance proof — ignoring stale rejection")
        return
      }

      ownership.outcome = "rejected"
      if (!this.attached) return
      this.clearStuckTimeout()
      if (!isGlassesConnected(useGlassesStore.getState().connection)) {
        console.log(
          "[OTA_PROGRESS] ota_start request ended while disconnected; deferring retry to reconnect arbitration",
        )
        return
      }
      if (this.retryCount < MAX_RETRIES - 1) {
        this.retryCount += 1
        const retryIntervalMs = this.isLegacySessionShapeNow() ? LEGACY_RETRY_INTERVAL_MS : RETRY_INTERVAL_MS
        console.log(
          `[OTA_PROGRESS] ota_start request ended without ack or activity; retrying after ${retryIntervalMs}ms (attempt ${
            this.retryCount + 1
          }/${MAX_RETRIES})`,
        )
        this.retryTimeout = setTimeout(() => {
          this.retryTimeout = null
          if (!isGlassesConnected(useGlassesStore.getState().connection)) {
            console.log("[OTA_PROGRESS] ota_start retry paused while disconnected; reconnect arbitration will resume")
            return
          }
          void this.sendOtaStartWithWatchdogs()
        }, retryIntervalMs)
      } else {
        console.log("[OTA_PROGRESS] sendOtaStart failed after max retries, failing session")
        this.setErrorMsg(OtaProgressMessages.sendOtaStartFailed, "start_failed")
      }
    }
  }

  /** Whether the hotspot transport serves the selected update (the person has answered the join). */
  private hotspotServing(): boolean {
    return hotspotOtaTransport.serves(this.preparedCheckResult)
  }

  private async teardownHotspotTransport(): Promise<void> {
    if (this.selectedTransport !== "hotspot" && !hotspotOtaTransport.isServing()) return
    const deviceRevision = otaDeviceSessionRevision()
    await hotspotOtaTransport.teardown()
    if (deviceRevision !== otaDeviceSessionRevision()) return
    this.hotspotPhase = "idle"
    this.hotspotArtifactPercent = null
    this.hotspotArtifact = null
    this.emitInternalChange()
  }

  /**
   * After sending ota_query_status, wait QUERY_REPLY_TIMEOUT_MS for the glasses
   * to reply with a useful ota_status. A unified session may start again only
   * after an explicit "idle" reply, or after a locally rejected ota_start has
   * produced no activity and no authoritative reply across reconnect. Legacy
   * builds ignore ota_query_status, so their established timeout fallback
   * remains the compatibility path.
   *
   * Cleared as soon as a non-idle otaStatus or any otaProgress lands in the
   * store (see the reaction block above). An idle reply intentionally does NOT
   * cancel the fallback, so reconnects against a wiped/lost session still recover.
   */
  private armQueryReplyFallback(reason: "reconnect" | "initial-mount" | "retry"): void {
    this.clearQueryReplyTimeout()
    this.queryReplyTimeout = setTimeout(() => {
      this.queryReplyTimeout = null
      const state = useGlassesStore.getState()
      // If we already got a useful reply, we'd have been cleared. Defensive
      // re-check: idle replies must not block the retry. Legacy-shaped state is
      // exempt (WP 8C-b): old (< 37) builds ignore ota_query_status entirely, so
      // whatever legacy-shaped status/progress sits in the store is a pre-query
      // leftover, not a reply — a NEW legacy event would have cleared this timer
      // through the reaction pass. Only a unified reply suppresses the fallback.
      const legacySession = this.isLegacySessionShapeNow()
      const otaStatus = this.otaStatusForAttempt(state.otaStatus)
      const otaProgress = this.otaProgressForAttempt(state.otaProgress)
      if (!legacySession && hasRecoveringOtaReply(otaStatus, otaProgress)) return
      const explicitIdle = otaStatus?.status === "idle"
      const rejectedStart = this.otaStartOwnership?.outcome === "rejected"
      if (!legacySession && !explicitIdle && !rejectedStart) {
        console.log(
          `[OTA_PROGRESS] watchdog: ota_query_status got no authoritative idle reply in ${QUERY_REPLY_TIMEOUT_MS}ms (reason=${reason}); preserving the existing session`,
        )
        return
      }
      // Don't fire if we've left the active phase (e.g. user backed out, error overlay).
      if (isTerminalForWatchdog(this.computeDisplayStateNow())) return
      let fallbackCause = "legacy query timeout"
      if (explicitIdle) fallbackCause = "idle ota_status"
      else if (rejectedStart) fallbackCause = "rejected ota_start with no recovery reply"
      console.log(`[OTA_PROGRESS] watchdog: ${fallbackCause} (reason=${reason}), falling back to ota_start`)
      this.retryCount = 0
      if (this.otaStartOwnership?.outcome !== "pending" && !this.prepareFreshOtaStartAttempt()) return
      void this.sendOtaStartWithWatchdogs()
    }, QUERY_REPLY_TIMEOUT_MS)
  }

  private armProgressTimeout(duration: number): void {
    this.clearProgressTimeout()
    this.progressTimeoutMs = duration
    this.progressTimeout = setTimeout(() => {
      this.progressTimeout = null
      if (isTerminalForWatchdog(this.computeDisplayStateNow())) return
      // A hotspot start still waiting on the person's join answer has nothing to stall on yet.
      if (
        this.selectedTransport === "hotspot" &&
        !this.hotspotServing() &&
        this.otaStartOwnership?.outcome === "pending"
      ) {
        this.armProgressTimeout(duration)
        return
      }
      console.log(`[OTA_PROGRESS] watchdog: progress stalled for ${duration}ms, failing`)
      this.failStalled("progress_stalled")
    }, duration)
  }

  // --- timer cleanup helpers ---

  private clearProgressTimeout(): void {
    if (this.progressTimeout) {
      clearTimeout(this.progressTimeout)
      this.progressTimeout = null
    }
  }

  private clearRetryTimeout(): void {
    if (this.retryTimeout) {
      clearTimeout(this.retryTimeout)
      this.retryTimeout = null
    }
  }

  private clearStuckTimeout(): void {
    if (this.stuckTimeout) {
      clearTimeout(this.stuckTimeout)
      this.stuckTimeout = null
    }
  }

  private clearGlobalTimeout(): void {
    if (this.globalTimeout) {
      clearTimeout(this.globalTimeout)
      this.globalTimeout = null
    }
    this.globalTimeoutStarted = false
  }

  private clearPingInterval(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval)
      this.pingInterval = null
    }
  }

  private clearDetourVersionPoll(): void {
    if (this.detourVersionPoll) {
      clearInterval(this.detourVersionPoll)
      this.detourVersionPoll = null
    }
  }

  private clearQueryReplyTimeout(): void {
    if (this.queryReplyTimeout) {
      clearTimeout(this.queryReplyTimeout)
      this.queryReplyTimeout = null
    }
  }

  private clearContinueLockoutTimer(): void {
    if (this.continueLockoutTimer) {
      clearTimeout(this.continueLockoutTimer)
      this.continueLockoutTimer = null
    }
  }

  private clearRestartRecoveryTimeout(): void {
    if (this.restartRecoveryTimeout) {
      clearTimeout(this.restartRecoveryTimeout)
      this.restartRecoveryTimeout = null
    }
  }

  private clearLegacyApkSettleTimer(): void {
    if (this.legacyApkSettleTimer) {
      clearTimeout(this.legacyApkSettleTimer)
      this.legacyApkSettleTimer = null
    }
  }

  private clearMtkSimulationTimers(): void {
    if (this.mtkStallDetectTimer) {
      clearTimeout(this.mtkStallDetectTimer)
      this.mtkStallDetectTimer = null
    }
    if (this.mtkSimTickTimer) {
      clearInterval(this.mtkSimTickTimer)
      this.mtkSimTickTimer = null
    }
  }

  /**
   * NOTE (WP 8C): the legacy apk settle timer and the MTK stall simulation timers are
   * deliberately NOT per-step watchdogs — a per-step failure must not kill them (the
   * legacy screen kept the simulation ticking through a watchdog failure, and the
   * settle latch resolves completion, not liveness). They are cleared on detach,
   * retry(), global timeout, and their own supersession paths.
   */
  private clearPerStepTimers(): void {
    this.clearRetryTimeout()
    this.clearStuckTimeout()
    this.clearProgressTimeout()
    this.clearQueryReplyTimeout()
  }

  private clearAllOtaTimers(): void {
    this.clearPerStepTimers()
    this.clearGlobalTimeout()
    this.clearPingInterval()
    this.clearDetourVersionPoll()
    this.clearLegacyApkSettleTimer()
    this.clearMtkSimulationTimers()
    this.clearRestartRecoveryTimeout()
  }
}

/** Singleton — one install session machine per app process (matches the single progress screen). */
export const otaInstallCoordinator = new OtaInstallCoordinator()
