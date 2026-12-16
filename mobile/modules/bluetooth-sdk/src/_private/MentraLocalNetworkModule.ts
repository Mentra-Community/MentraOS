import {NativeModule, requireOptionalNativeModule} from "expo"

export type NetworkCapabilitiesDiagnostic = {
  wifi: boolean
  cellular: boolean
  ethernet: boolean
  vpn: boolean
  internet: boolean
  validated: boolean
  captivePortal: boolean
}

export type NetworkObservation = {
  present: boolean
  // A present network with null capabilities has disappeared or cannot be inspected.
  capabilities: NetworkCapabilitiesDiagnostic | null
}

export type NetworkDiagnostics = {
  sampledAtMs: number
  processBound: NetworkObservation
  // ConnectivityManager.activeNetwork is the caller's active default, not a privileged global read.
  activeNetwork: NetworkObservation
  glassesLocal: NetworkObservation
  processBoundMatchesActive: boolean
  processBoundMatchesGlassesLocal: boolean
  activeNetworkMatchesGlassesLocal: boolean
}

export type LocalNetworkResponse = {
  status: number
  headers: Record<string, string>
  bodyBase64: string
}

export type LocalNetworkDownloadResult = {
  statusCode: number
  bytesWritten: number
  headers: Record<string, string>
}

export type LocalNetworkDownloadProgress = {
  requestId: string
  bytesWritten: number
  contentLength: number
  statusCode?: number
  headers?: Record<string, string>
}

/** The glasses Wi-Fi link as the SDK's native service reports it. */
export type NativeGlassesWifiBinding = {
  ssid: string
  password: string
  gateway: string
  phoneIpv4?: string
  frequency?: number
  kind: "hotspot" | "wifi_direct"
}

export type NativeGlassesWifiHoldResult =
  | {ok: true; binding: NativeGlassesWifiBinding}
  | {ok: false; stage?: "enable" | "join"; code?: string; message: string; cancelled: boolean}

export type NativeGlassesWifiHoldEvent =
  | {holdId: string; type: "lost"; reason: string; deadlineAt: number}
  | {holdId: string; type: "restored"; binding: NativeGlassesWifiBinding}
  | {holdId: string; type: "ended"; reason: string}

type LocalNetworkEvents = {
  downloadProgress: (event: LocalNetworkDownloadProgress) => void
  uploadProgress: (event: {requestId: string; bytesSent: number; contentLength: number}) => void
  /** A text message on a socket from `openSocket`. */
  socketMessage: (event: {socketId: string; text: string}) => void
  /** A socket from `openSocket` ended, once, whoever ended it. */
  socketClosed: (event: {socketId: string; reason: string}) => void
  /** The link went up (its binding) or down (null), whoever holds it. */
  glassesWifiLinkChanged: (event: {binding: NativeGlassesWifiBinding | null}) => void
  /** A hold's link was lost, restored or ended. */
  glassesWifiHoldEvent: (event: NativeGlassesWifiHoldEvent) => void
  /** A hold's step before the join is due: answer with `glassesWifiBeforeJoinDone`. */
  glassesWifiBeforeJoin: (event: {holdId: string; ssid: string}) => void
  /** iOS: a hold's join has waited a few seconds for Local Network access. */
  glassesWifiPermissionRequired: (event: {holdId: string; systemAnswer: string}) => void
  /** A line of narration for a hold that shows its steps. */
  glassesWifiReport: (event: {holdId: string; line: string}) => void
  /** A Wi-Fi Direct join failed while the link was held. */
  glassesWifiJoinFailure: (event: {stage: "enable" | "join"; code?: string; message: string; consumers: string[]}) => void
}

/**
 * The glasses Wi-Fi link's native side: a bridge to the native SDK's glasses Wi-Fi service, which
 * owns the link (holds, joins, losses and restores), and the requests to the glasses bound to it.
 */
declare class MentraLocalNetworkNativeModule extends NativeModule<LocalNetworkEvents> {
  /** Android only. */
  getNetworkDiagnostics(): NetworkDiagnostics
  cacheDirectory(): string
  /** Resolves after `ms`, also while the app is in the background. */
  delay(ms: number): Promise<void>
  /** Whether the OS reports the phone's own internet now. */
  phoneHasInternet(): Promise<boolean>
  /** Whether the OS reports the phone's own internet within `timeoutMs`. */
  awaitPhoneInternet(timeoutMs: number): Promise<boolean>
  /** The link as it is now, or null when it is down. */
  glassesWifiLink(): NativeGlassesWifiBinding | null
  /** `wifiDirectOnly` is Android only: iOS joins the hotspot, so the JavaScript refuses a Direct-only hold there. */
  glassesWifiHold(
    holdId: string,
    consumer: string,
    purpose: string,
    beforeJoin: boolean,
    wifiDirectOnly?: boolean,
  ): Promise<NativeGlassesWifiHoldResult>
  glassesWifiBeforeJoinDone(holdId: string, error: string | null): Promise<void>
  glassesWifiHoldIfUp(holdId: string, consumer: string): Promise<{ok: true; binding: NativeGlassesWifiBinding} | null>
  /** Gives a hold back, also one still waiting for the link. */
  glassesWifiRelease(holdId: string): Promise<void>
  /** Android only: a request over the joined network. */
  request(
    requestId: string,
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | null,
    timeoutMs: number,
  ): Promise<LocalNetworkResponse>
  download(
    requestId: string,
    url: string,
    destination: string,
    headers: Record<string, string>,
    connectionTimeoutMs: number,
    readTimeoutMs: number,
  ): Promise<LocalNetworkDownloadResult>
  /** POSTs the file at `source` as the body; progress comes as `uploadProgress`. */
  upload(
    requestId: string,
    url: string,
    source: string,
    headers: Record<string, string>,
    connectionTimeoutMs: number,
    readTimeoutMs: number,
  ): Promise<{statusCode: number; body: string}>
  /** Resolves once the WebSocket to `url` is open. */
  openSocket(socketId: string, url: string, timeoutMs: number): Promise<void>
  /** False when the socket is gone. */
  socketSend(socketId: string, text: string): Promise<boolean>
  closeSocket(socketId: string): Promise<void>
  cancel(requestId: string): Promise<void>
}

export default requireOptionalNativeModule<MentraLocalNetworkNativeModule>("MentraLocalNetwork")
