// The glasses Wi-Fi link's uploads, for the transport only.
// eslint-disable-next-line no-restricted-imports
import {onUploadProgress, upload} from "../../glasses-wifi/native"
import {glassesWifiBinding, holdGlassesWifiIfUp, onGlassesWifiUp} from "../../glasses-wifi/service"
import {whileServed} from "./served"
import type {FileLink} from "./types"

/** The glasses' camera server, where the transport's uploads go. */
export const GLASSES_SERVER_PORT = 8089
/** The camera server's POST for a file to an endpoint; the body is the file. */
export const TRANSPORT_FILE_PATH = "/transport/file"

/**
 * Files over the glasses Wi-Fi link: one POST to the camera server, held for its duration so the
 * link isn't taken down under it. It never brings the link up itself.
 */
export function wifiFileLink(): FileLink {
  return {
    name: "wifi",
    ...whileServed(() => glassesWifiBinding() !== null, onGlassesWifiUp),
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
