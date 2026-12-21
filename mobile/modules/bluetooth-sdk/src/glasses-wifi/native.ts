import {PermissionsAndroid, Platform, type Permission} from "react-native"

// The glasses Wi-Fi requests' one JavaScript caller.
// eslint-disable-next-line no-restricted-imports
import MentraLocalNetwork from "../_private/MentraLocalNetworkModule"

/**
 * Requests to the glasses over the glasses Wi-Fi link, which the native SDK's glasses Wi-Fi service
 * holds. Android scopes requests to the link. Both platforms authenticate LAN traffic in native code.
 */

export type JoinPurpose = "outgoing-client" | "incoming-server"

const native = () => {
  if (!MentraLocalNetwork) throw new Error("The glasses Wi-Fi link is not available in this native build")
  return MentraLocalNetwork
}

const requestId = (prefix: string) => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`

/** Android: Nearby devices exists from API 33; before it, Wi-Fi scans and Wi-Fi Direct need fine location. */
export function wifiPermissionForAndroid(apiLevel: number): Permission {
  return apiLevel >= 33
    ? PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES
    : PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION
}

/** Which runtime permission a join to the glasses' Wi-Fi needs on this phone: none on iOS. */
export function wifiPermissionKind(): "nearby_devices" | "location" | null {
  if (Platform.OS !== "android") return null
  return wifiPermissionForAndroid(Number(Platform.Version)) === PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION
    ? "location"
    : "nearby_devices"
}

/**
 * Android: the permission any join to the glasses' Wi-Fi needs (Nearby devices from Android 13, location before),
 * asked for once when it isn't granted. Without it Wi-Fi Direct can't run, and the phone would fall back to the
 * glasses' hotspot, which takes its Wi-Fi internet. Resolves to whether it's granted; true on iOS.
 */
export async function ensureWifiPermission(): Promise<boolean> {
  if (Platform.OS !== "android") return true
  const permission = wifiPermissionForAndroid(Number(Platform.Version))
  if (await PermissionsAndroid.check(permission)) return true
  return (await PermissionsAndroid.request(permission)) === PermissionsAndroid.RESULTS.GRANTED
}

/** Whether the OS reports the phone's own internet now: a validated default network. */
export async function phoneHasInternet(): Promise<boolean> {
  return await native().phoneHasInternet()
}

/** Whether the OS reports the phone's own internet within `timeoutMs`; resolves at once when it already does. */
export async function awaitPhoneInternet(timeoutMs: number): Promise<boolean> {
  return await native().awaitPhoneInternet(Math.max(0, Math.round(timeoutMs)))
}

/** The native link owns LAN authentication. Never let an expired session alias reach system DNS. */
export function isScoped(url?: string): boolean {
  if (url && /^http:\/\/mentra-[a-f0-9-]+\.invalid:8089\//i.test(url)) return true
  const binding = MentraLocalNetwork?.glassesWifiLink()
  return binding?.kind === "lan" || (Platform.OS === "android" && !!binding)
}

/** An HTTP request over the native glasses link. The body comes back as base64. */
export function request(
  requestId: string,
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string | null,
  timeoutMs: number,
): Promise<{status: number; headers: Record<string, string>; bodyBase64: string}> {
  return native().request(requestId, url, method, headers, body, timeoutMs)
}

/** Stop a request in progress. */
export async function cancel(requestId: string): Promise<void> {
  await MentraLocalNetwork?.cancel(requestId)
}

/** POST the file at `source` to the glasses over the link; progress comes by `onUploadProgress`. */
export function upload(
  requestId: string,
  url: string,
  source: string,
  headers: Record<string, string>,
  timeouts: {connectionMs: number; readMs: number},
): Promise<{statusCode: number; body: string}> {
  return native().upload(requestId, url, source, headers, timeouts.connectionMs, timeouts.readMs)
}

export function onUploadProgress(
  listener: (event: {requestId: string; bytesSent: number; contentLength: number}) => void,
): () => void {
  if (!MentraLocalNetwork) return () => {}
  const subscription = MentraLocalNetwork.addListener("uploadProgress", listener)
  return () => subscription.remove()
}

/** A WebSocket to the glasses over the link, opened by the phone. */
export type GlassesSocket = {
  send(text: string): Promise<boolean>
  close(): Promise<void>
}

/** Resolves once the socket is open; `onClosed` runs once, whoever ends it. */
export async function openSocket(
  url: string,
  timeoutMs: number,
  onText: (text: string) => void,
  onClosed: (reason: string) => void,
): Promise<GlassesSocket> {
  const module = native()
  const socketId = requestId("socket")
  const messages = module.addListener("socketMessage", (event) => {
    if (event.socketId === socketId) onText(event.text)
  })
  const closed = module.addListener("socketClosed", (event) => {
    if (event.socketId !== socketId) return
    messages.remove()
    closed.remove()
    onClosed(event.reason)
  })
  try {
    await module.openSocket(socketId, url, timeoutMs)
  } catch (error) {
    messages.remove()
    closed.remove()
    throw error
  }
  return {
    send: (text) => module.socketSend(socketId, text),
    close: () => module.closeSocket(socketId),
  }
}

/** A wait that keeps running while the app is in the background, unlike a JS timer on Android. */
export function delay(ms: number): Promise<void> {
  const nativeDelay = MentraLocalNetwork?.delay
  if (typeof nativeDelay === "function") return nativeDelay.call(MentraLocalNetwork, Math.max(0, Math.round(ms)))
  return new Promise((resolve) => setTimeout(resolve, ms))
}
