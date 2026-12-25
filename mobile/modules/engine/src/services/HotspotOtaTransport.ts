import NetInfo from "@react-native-community/netinfo"
import {otaServer} from "@mentra/bluetooth-sdk/ota-transport"
import {Platform} from "react-native"
import WifiManager from "react-native-wifi-reborn"
import {getConfigValues, getUiSeams} from "../runtime/bootstrap"
import {BgTimer} from "../utils/timers"
import {otaDeviceSessionRevision} from "./OtaDeviceSession"
import type {OtaCheckCurrentGlassesResult} from "./OtaUpdateCheckService"
import {
  cleanupArtifacts,
  OtaArtifactError,
  planArtifacts,
  prepareArtifacts,
  rewriteManifestForLocalServer,
  type OtaArtifactDownloadProgress,
  type PreparedOtaArtifact,
} from "./OtaArtifactDownloader"
import {useGlassesStore} from "../stores/glasses"
import {usableSerial} from "./fleet/glassesIdentity"
import {
  ensureGlassesWifiPermission,
  glassesWifiPermissionKind,
  GlassesWifiError,
  openFastLink,
  backgroundDelay,
  linkState,
  type FastLink,
} from "@mentra/bluetooth-sdk/glasses-wifi"
import {joinedGlassesIdentity} from "./HotspotGlassesIdentity"
import {hotspotStartErrorCode} from "./OtaErrorMapping"
import {localNetworkErrorDetails, type LocalNetworkErrorDetails} from "./asg/localNetworkTransport"

export type HotspotOtaPhase = "idle" | "downloading" | "starting_hotspot" | "joining_hotspot" | "serving"

export type HotspotOtaProgress = {
  phase: HotspotOtaPhase
  artifact?: OtaArtifactDownloadProgress
}

export type HotspotOtaErrorCode =
  | "hotspot_wifi_permission_denied"
  | "hotspot_location_permission_denied"
  | "hotspot_wifi_disabled"
  | "hotspot_location_denied"
  | "hotspot_start_failed"
  | "hotspot_restart_required"
  | "hotspot_join_failed"
  | "hotspot_other_glasses"
  | "hotspot_server_failed"

/** Mac causes that need Location Services and Mentra's Location access, not Wi-Fi. */
const MAC_LOCATION_CAUSE =
  /^(Location (access is|services are) required to |Mac hotspot Location authorization is unavailable)/

/** Joins after the first that may land on other glasses before the update stops and says so. */
const WRONG_GLASSES_REJOINS = 2
const OTA_LINK_WAIT_MS = 3 * 60_000
/** How long a restart waits for the released link to go down: it lingers 5 s, then the glasses are told. */
const LINK_DOWN_WAIT_MS = 15_000

export class HotspotOtaTransportError extends Error {
  constructor(
    public readonly code: HotspotOtaErrorCode,
    message: string,
    public readonly nativeError?: LocalNetworkErrorDetails,
    cause?: unknown,
  ) {
    super(message)
    this.name = "HotspotOtaTransportError"
    // The link's own error, so a failure the link already reported is not reported again.
    if (cause !== undefined) Object.assign(this, {cause})
  }
}

/** Owns the single phone-side endpoint and the Wi-Fi hold for one hotspot OTA attempt. */
type EndpointWaiter = {
  resolve: (url: string) => void
  reject: (error: Error) => void
  isWanted: () => boolean
}

class HotspotOtaTransport {
  private wifi: FastLink | null = null
  /** Aborts a hold still waiting for the link when the attempt is torn down. */
  private holding: AbortController | null = null
  private active = false
  private prepared: PreparedOtaArtifact[] = []
  private serverStarted = false
  private teardownPromise: Promise<void> | null = null
  private preparing: Promise<string | null> | null = null
  private generation = 0
  /** The update being served, and the manifest URL the glasses can reach it at; null while the link is down. */
  private served: OtaCheckCurrentGlassesResult | null = null
  private url: string | null = null
  /** Starts waiting for the link to come back; the restored address goes to them. */
  private waiters: EndpointWaiter[] = []

  /**
   * Prepare one update on the Wi-Fi link. Return null for uploads, otherwise the phone's manifest URL.
   * The transport owns that URL from then on: ask `endpoint()` for it before each ota_start. When
   * the link comes back at another address (the ASG app replaced itself, the glasses rebooted),
   * a start waiting in `endpoint()` gets the new URL; with none waiting, `onEndpoint` gets it so the
   * glasses resume the update from there.
   */
  async prepare(
    checkResult: OtaCheckCurrentGlassesResult,
    onProgress?: (progress: HotspotOtaProgress) => void,
    onEndpoint?: (manifestUrl: string) => void,
    live2?: "client" | "system" | "factory-system",
  ): Promise<string | null> {
    const ownerRevision = otaDeviceSessionRevision()
    if (this.teardownPromise) await this.teardownPromise
    if (ownerRevision !== otaDeviceSessionRevision()) throw new Error("The OTA glasses have changed")
    // A teardown whose hotspot shutdown went unconfirmed (glasses whose replies are queued behind
    // a file transfer) leaves its cleanup here. Retry it rather than refuse every later attempt.
    if (this.wifi && !this.active && !this.preparing) {
      try {
        await this.teardown()
      } catch (cleanupError) {
        console.warn("[OTA_PROGRESS] leftover cleanup failed", localNetworkErrorDetails(cleanupError))
      }
      if (ownerRevision !== otaDeviceSessionRevision()) throw new Error("The OTA glasses have changed")
    }
    if (this.wifi || this.active || this.preparing || this.serverStarted || this.prepared.length) {
      throw new Error("A hotspot OTA transport is active or still needs cleanup")
    }
    if (!checkResult.manifestBody) throw new Error("The selected OTA check has no manifest body")
    const generation = ++this.generation
    const assertCurrent = () => {
      if (generation !== this.generation || ownerRevision !== otaDeviceSessionRevision()) {
        throw new Error("The OTA glasses have changed")
      }
    }
    const preparation = this.prepareAttempt(checkResult, assertCurrent, onProgress, onEndpoint, live2)
    this.preparing = preparation
    try {
      return await preparation
    } catch (error) {
      // Remove our promise before waiting on teardown, which joins preparation.
      if (this.preparing === preparation) this.preparing = null
      try {
        await this.teardown()
      } catch (cleanupError) {
        console.warn("[OTA_PROGRESS] cleanup failed", localNetworkErrorDetails(cleanupError))
      }
      throw error
    } finally {
      if (this.preparing === preparation) this.preparing = null
    }
  }

  /**
   * Take the link down and bring it up again for the Live 2 update being sent, whose files stay on the
   * phone (each is verified again). A hold that followed the release at once would get the same link, so
   * this waits for it to go; one that another feature holds stays up.
   */
  async restartLink(checkResult: OtaCheckCurrentGlassesResult, live2: "client" | "system"): Promise<void> {
    if (!this.serves(checkResult)) throw new Error("The OTA transfer is no longer active")
    const teardown = this.teardown(true)
    const generation = this.generation
    await teardown
    const deadline = Date.now() + LINK_DOWN_WAIT_MS
    while (linkState().fast === "up" && Date.now() < deadline && generation === this.generation) {
      await backgroundDelay(250)
    }
    if (generation !== this.generation) throw new Error("The hotspot OTA transport was torn down")
    await this.prepare(checkResult, undefined, undefined, live2)
  }

  /** Outbound ranges wait on the Wi-Fi hold, never on a phone HTTP listener. */
  async waitForUpload(checkResult: OtaCheckCurrentGlassesResult): Promise<void> {
    const wifi = this.wifi
    if (!wifi || !this.serves(checkResult) || this.serverStarted)
      throw new Error("The OTA transfer is no longer active")
    await wifi.ready(this.holding?.signal)
    if (this.wifi !== wifi || !this.serves(checkResult)) throw new Error("The OTA glasses have changed")
  }

  /** The phone's copy of artifact `sha256` of the update prepared from [checkResult], or null. */
  artifactPath(checkResult: OtaCheckCurrentGlassesResult, sha256: string): string | null {
    if (!this.serves(checkResult)) return null
    return this.prepared.find((artifact) => artifact.sha256 === sha256)?.filePath ?? null
  }

  /** Whether this transport is serving (or still holds) an update. */
  isServing(): boolean {
    return this.active
  }

  /** Whether this transport is serving the update prepared from [checkResult]. */
  serves(checkResult: OtaCheckCurrentGlassesResult | null): boolean {
    return this.active && checkResult !== null && this.served === checkResult
  }

  /**
   * The manifest URL the glasses can reach now for the update prepared from [checkResult], or null
   * when this transport does not serve it. While the link is down this waits for it to come back
   * and resolves with the new address; it rejects if the link ends or the transport is torn down.
   * [isWanted] says whether the caller still wants it: when nobody waiting does, `onEndpoint` does.
   */
  endpoint(checkResult: OtaCheckCurrentGlassesResult, isWanted: () => boolean): Promise<string | null> {
    if (!this.serves(checkResult) || !this.serverStarted) return Promise.resolve(null)
    if (this.url) return Promise.resolve(this.url)
    return new Promise((resolve, reject) => this.waiters.push({resolve, reject, isWanted}))
  }

  private settleWaiters(result: {url: string} | {error: Error}): boolean {
    const waiters = this.waiters
    this.waiters = []
    const wanted = waiters.some((waiter) => waiter.isWanted())
    for (const waiter of waiters) {
      if ("url" in result) waiter.resolve(result.url)
      else waiter.reject(result.error)
    }
    return wanted
  }

  private async prepareAttempt(
    checkResult: OtaCheckCurrentGlassesResult,
    assertCurrent: () => void,
    onProgress?: (progress: HotspotOtaProgress) => void,
    onEndpoint?: (manifestUrl: string) => void,
    live2?: "client" | "system" | "factory-system",
  ): Promise<string | null> {
    const manifestBody = checkResult.manifestBody
    if (!manifestBody) throw new Error("The selected OTA check has no manifest body")
    try {
      await this.ensureAndroidWifiPermission()
      assertCurrent()
      await this.ensureAndroidWifiEnabled()
      assertCurrent()
      onProgress?.({phase: "downloading"})
      const outgoing = live2 === "system" || live2 === "client"
      this.prepared = await prepareArtifacts(
        planArtifacts(live2 ? {...checkResult, updates: [live2 === "client" ? "apk" : "mtk"]} : checkResult),
        (artifact) => onProgress?.({phase: "downloading", artifact}),
        Platform.OS === "ios" ? this.downloadIosArtifact : undefined,
      )

      assertCurrent()
      onProgress?.({phase: "starting_hotspot"})
      const bluetoothSerial = usableSerial(useGlassesStore.getState())
      let address: string | undefined
      let revision = 0
      for (let join = 1; ; join++) {
        // The glasses Wi-Fi service turns the hotspot on and joins it, or shares the link held.
        this.holding = new AbortController()
        this.wifi = await openFastLink({
          consumer: "hotspot-ota",
          purpose: outgoing ? "outgoing-client" : "incoming-server",
          signal: this.holding.signal,
        })
        address = this.wifi.binding.phoneIpv4
        const wifi = this.wifi
        let loss: Promise<void> | null = null
        // Watch from acquisition, including the identity check and outgoing uploads.
        wifi.onChange((event) => {
          if (this.wifi !== wifi || this.holding?.signal.aborted) return
          revision++
          if (event.type === "lost") {
            this.url = null
            if (loss) return
            const wait = backgroundDelay(OTA_LINK_WAIT_MS)
            loss = wait
            void wait.then(() => {
              if (loss !== wait || this.wifi !== wifi || this.holding?.signal.aborted) return
              this.settleWaiters({error: new Error("The glasses Wi-Fi link did not return in time")})
              void this.teardown().catch((error) => console.warn("[OTA_PROGRESS] link timeout cleanup failed", error))
            })
            return
          }
          loss = null
          address = event.binding.phoneIpv4
          if (outgoing || !this.active) return
          const restored = revision
          this.serve(manifestBody, event.binding.phoneIpv4, assertCurrent).then(
            (url) => {
              if (this.wifi !== wifi || !this.active || restored !== revision || this.holding?.signal.aborted) return
              this.url = url
              if (!this.settleWaiters({url})) onEndpoint?.(url)
            },
            (error) => {
              if (this.wifi !== wifi || restored !== revision || this.holding?.signal.aborted) return
              console.warn("[OTA_PROGRESS] serving at the restored address failed", error)
              this.settleWaiters({error: error instanceof Error ? error : new Error(String(error))})
            },
          )
        })
        onProgress?.({phase: "joining_hotspot"})
        assertCurrent()
        // Near many pairs, the network joined may belong to other glasses; the update must reach these.
        if ((await joinedGlassesIdentity(this.wifi.binding.gateway, bluetoothSerial)) !== "other_glasses") break
        assertCurrent()
        console.warn(`[OTA_PROGRESS] the hotspot joined belongs to other glasses (join ${join}) - leaving it`)
        const wrong = this.wifi
        this.wifi = null
        await wrong.close()
        assertCurrent()
        if (join > WRONG_GLASSES_REJOINS) {
          throw new HotspotOtaTransportError(
            "hotspot_other_glasses",
            "The hotspot joined belongs to other glasses, not the connected pair",
          )
        }
      }
      assertCurrent()
      // A loss during initial publication invalidates that URL. Publish again at the
      // restored address, even if the link returned before the first start completed.
      let manifestUrl: string | null = null
      if (!outgoing) {
        for (;;) {
          await this.wifi.ready(this.holding.signal)
          assertCurrent()
          const serving = revision
          manifestUrl = await this.serve(manifestBody, address, assertCurrent)
          assertCurrent()
          if (revision === serving) break
        }
      }
      this.active = true
      this.served = checkResult
      this.url = manifestUrl
      onProgress?.({phase: "serving"})
      return manifestUrl
    } catch (error) {
      if (error instanceof OtaArtifactError || error instanceof HotspotOtaTransportError) {
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof GlassesWifiError && error.code === "SOFTAP_WIFI_DISABLED") {
        throw new HotspotOtaTransportError("hotspot_wifi_disabled", "Phone Wi-Fi is off")
      }
      if (error instanceof GlassesWifiError && error.stage === "enable") {
        throw new HotspotOtaTransportError(hotspotStartErrorCode(message), message)
      }
      if (error instanceof GlassesWifiError) {
        const nativeError = localNetworkErrorDetails(error.cause)
        if (MAC_LOCATION_CAUSE.test(nativeError.message ?? "")) {
          throw new HotspotOtaTransportError("hotspot_location_denied", message, nativeError, error)
        }
        throw new HotspotOtaTransportError("hotspot_join_failed", message, nativeError, error)
      }
      throw new HotspotOtaTransportError("hotspot_server_failed", message)
    }
  }

  /**
   * Start exactly one native listener on [address] to learn its port, then atomically replace the
   * placeholder with the manifest rewritten for it, before the glasses are given the URL.
   */
  private async serve(manifestBody: string, address: string | undefined, assertCurrent: () => void): Promise<string> {
    const artifactPaths = Object.fromEntries(this.prepared.map((artifact) => [artifact.sha256, artifact.filePath]))
    if (this.serverStarted) await otaServer.stop()
    const server = await otaServer.start("{}", artifactPaths, address)
    this.serverStarted = true
    assertCurrent()
    const manifest = rewriteManifestForLocalServer(manifestBody, this.prepared, server.baseUrl)
    const published = await otaServer.start(manifest, artifactPaths, server.host)
    assertCurrent()
    if (published.manifestUrl !== server.manifestUrl) {
      throw new Error("Local OTA server endpoint changed while publishing the manifest")
    }
    return published.manifestUrl
  }

  /** Ask for the glasses Wi-Fi link's permission before downloading, not after, when the join would need it. */
  private async ensureAndroidWifiPermission(): Promise<void> {
    if (await ensureGlassesWifiPermission()) return
    // Android 12 and older ask for location, not Nearby devices: the message names the one refused.
    if (glassesWifiPermissionKind() === "location") {
      throw new HotspotOtaTransportError(
        "hotspot_location_permission_denied",
        "Location permission is required to connect to the glasses hotspot",
      )
    }
    throw new HotspotOtaTransportError(
      "hotspot_wifi_permission_denied",
      "Nearby devices permission is required to connect to the glasses hotspot",
    )
  }

  /**
   * WifiNetworkSpecifier fails as Unavailable at once while the radio is off, which reads as a
   * broken glasses hotspot. Ask before downloading, through the host's Wi-Fi prompt when it has one.
   */
  private async ensureAndroidWifiEnabled(): Promise<void> {
    if (Platform.OS !== "android") return
    // A probe that throws is unknown, not off: the join still reports its own failure.
    if (await WifiManager.isEnabled().catch(() => true)) return
    const result = await getUiSeams()
      .requestPhoneWifiEnable?.()
      .catch(() => null)
    if (result?.enabled === true) {
      // A host's offline otaSource downloads nothing: the radio is all the hotspot join needs.
      if (!getConfigValues().otaSource) await this.waitForWifiInternet()
      return
    }
    throw new HotspotOtaTransportError("hotspot_wifi_disabled", "Phone Wi-Fi is off")
  }

  /**
   * A radio just turned on joins a saved network a few seconds later, and Android then drops
   * cellular as the default network, aborting any download started on it. Let that happen
   * first. Without a joinable network, download over the current one after the bound.
   */
  private async waitForWifiInternet(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const state = await NetInfo.fetch().catch(() => null)
      if (state?.type === "wifi" && state.isConnected && state.isInternetReachable !== false) return
      await new Promise<void>((resolve) => BgTimer.setTimeout(resolve, 500))
    }
    console.log("[OTA_PROGRESS] Wi-Fi is on but not the internet route yet; downloading anyway")
  }

  private downloadIosArtifact = async (
    entry: {url: string},
    destination: string,
    onProgress?: (bytesWritten: number, contentLength: number) => void,
  ): Promise<{statusCode: number}> => {
    const subscription = otaServer.onArtifactDownloadProgress((event) => {
      if (event.destination === destination) onProgress?.(event.bytesWritten, event.contentLength)
    })
    try {
      return await otaServer.downloadArtifact(entry.url, destination)
    } finally {
      subscription.remove()
    }
  }

  async teardown(keepArtifacts = false): Promise<void> {
    this.generation += 1
    this.served = null
    this.url = null
    this.settleWaiters({error: new Error("The hotspot OTA transport was torn down")})
    if (this.teardownPromise) return this.teardownPromise
    this.teardownPromise = (async () => {
      // The join has no time limit: give back a hold still waiting so preparation can settle.
      this.holding?.abort()
      await this.preparing?.catch(() => {})
      const errors: unknown[] = []
      if (this.serverStarted) {
        try {
          await otaServer.stop()
          this.serverStarted = false
        } catch (error) {
          errors.push(error)
        }
      }
      if (!this.serverStarted) {
        // A server that has not stopped can still read these files.
        try {
          if (!keepArtifacts) await cleanupArtifacts()
          this.prepared = []
        } catch (error) {
          errors.push(error)
        }
      }
      this.active = false
      if (errors.length) throw errors[0]
      const wifi = this.wifi
      this.wifi = null
      await wifi?.close()
    })()
    try {
      await this.teardownPromise
    } finally {
      this.teardownPromise = null
    }
  }
}

export const hotspotOtaTransport = new HotspotOtaTransport()
