// The glasses Wi-Fi link's own sockets and uploads, for the transport only.
// eslint-disable-next-line no-restricted-imports
import {openSocket, onUploadProgress, upload, type GlassesSocket} from "../../glasses-wifi/native"
import {glassesWifiBinding, holdGlassesWifiIfUp, onGlassesWifiUp} from "../../glasses-wifi/service"
import type {FileLink, MessageLink} from "./types"

/** The glasses' camera server, where the transport's socket and uploads go. */
export const GLASSES_SERVER_PORT = 8089
/** The camera server's WebSocket for transport frames, both directions. */
export const TRANSPORT_SOCKET_PATH = "/transport"
/** The camera server's POST for a file to an endpoint; the body is the file. */
export const TRANSPORT_FILE_PATH = "/transport/file"

const SOCKET_OPEN_TIMEOUT_MS = 5_000
const SOCKET_RETRY_MS = 5_000
const SOCKET_RETRY_MAX_MS = 60_000

/**
 * Messages over the glasses Wi-Fi link while it is up, on one WebSocket the phone opens to the
 * glasses' camera server. It rides the link without holding it: whoever brought it up decides when
 * it goes down, and the socket goes with it.
 */
export function wifiMessageLink(): MessageLink {
  let socket: GlassesSocket | null = null
  let opening = false
  const changeListeners = new Set<(up: boolean) => void>()
  const frameListeners = new Set<(frame: string) => void>()

  const setSocket = (next: GlassesSocket | null) => {
    if ((socket === null) === (next === null)) {
      socket = next
      return
    }
    socket = next
    for (const listener of changeListeners) listener(next !== null)
  }

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  // Tries for as long as the Wi-Fi link is up, backing off, and stops when it goes down.
  const open = async () => {
    if (opening || socket) return
    opening = true
    try {
      for (let delay = SOCKET_RETRY_MS; ; delay = Math.min(delay * 2, SOCKET_RETRY_MAX_MS)) {
        const binding = glassesWifiBinding()
        if (!binding) return
        let closed = false
        try {
          const opened: GlassesSocket = await openSocket(
            `ws://${binding.gateway}:${GLASSES_SERVER_PORT}${TRANSPORT_SOCKET_PATH}`,
            SOCKET_OPEN_TIMEOUT_MS,
            (frame) => frameListeners.forEach((listener) => listener(frame)),
            (reason) => {
              closed = true
              console.warn(`[Transport] The Wi-Fi socket closed: ${reason}`)
              if (socket !== opened) return
              setSocket(null)
              void wait(SOCKET_RETRY_MS).then(open)
            },
          )
          if (!glassesWifiBinding()) {
            void opened.close()
            return
          }
          if (!closed) {
            setSocket(opened)
            return
          }
        } catch (error) {
          console.warn("[Transport] The Wi-Fi socket did not open", error)
        }
        await wait(delay)
      }
    } finally {
      opening = false
    }
  }

  onGlassesWifiUp((up) => {
    if (up) void open()
    else if (socket) {
      void socket.close()
      setSocket(null)
    }
  })
  if (glassesWifiBinding()) void open()

  return {
    name: "wifi",
    up: () => socket !== null,
    onChange(listener) {
      changeListeners.add(listener)
      return () => {
        changeListeners.delete(listener)
      }
    },
    async send(frame) {
      if (!socket || !(await socket.send(frame))) throw new Error("the Wi-Fi socket is not open")
    },
    onFrame(listener) {
      frameListeners.add(listener)
      return () => {
        frameListeners.delete(listener)
      }
    },
  }
}

/**
 * Files over the glasses Wi-Fi link: one POST to the camera server, held for its duration so the
 * link isn't taken down under it. It never brings the link up itself.
 */
export function wifiFileLink(): FileLink {
  return {
    name: "wifi",
    up: () => glassesWifiBinding() !== null,
    onChange: onGlassesWifiUp,
    carries: () => true,
    async send(endpoint, file, onProgress) {
      const hold = await holdGlassesWifiIfUp(`transport ${file.name}`)
      if (!hold) throw new Error("the Wi-Fi link went down")
      const requestId = `transport_${Date.now()}_${Math.random().toString(36).slice(2)}`
      const progress = onProgress
        ? onUploadProgress((event) => {
            if (event.requestId === requestId) onProgress(event.bytesSent, file.size)
          })
        : () => {}
      try {
        const {statusCode, body} = await upload(
          requestId,
          `http://${hold.binding.gateway}:${GLASSES_SERVER_PORT}${TRANSPORT_FILE_PATH}`,
          file.path,
          {"X-Transport-Endpoint": endpoint, "X-File-Name": file.name, "X-File-Sha256": file.sha256},
          {connectionMs: 10_000, readMs: 60_000},
        )
        if (statusCode < 200 || statusCode > 299) throw new Error(`the glasses answered ${statusCode}: ${body}`)
      } finally {
        progress()
        await hold.release()
      }
    },
  }
}
