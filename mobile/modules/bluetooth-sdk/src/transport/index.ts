/**
 * `@mentra/bluetooth-sdk/transport`: the glasses transport (design_docs/platform/connectivity/
 * glasses-transport). Features send messages and files to an endpoint on the glasses; the
 * transport picks the link. Features never reach a link themselves.
 *
 * Messages and files go through the native SDK's transport, the one every app has, with or without
 * JavaScript: it picks the link, waits for one, acknowledges and retries. Messages go over
 * Bluetooth, then Wi-Fi; files to the ASG client over Wi-Fi, and the BES firmware to the BES
 * updater over the BES update channel. The glasses' messages arrive through the SDK's own events,
 * as every glasses message does. On glasses that don't serve the transport (Mentra Live), a send
 * fails at once with `NoRouteError`.
 */
// eslint-disable-next-line no-restricted-imports
import PrivateBluetoothSdkModule from "../_private/BluetoothSdkModule"
import {createTransport, type Endpoint, type Link, type Transport} from "./transport"

export {
  NoRouteError,
  type Endpoint,
  type GlassesMessage,
  type Link,
  type OutgoingFile,
  type Reply,
  type Transport,
} from "./transport"

let instance: Transport | null = null

/** The app's one transport to the connected glasses, made on first use. */
export function glassesTransport(): Transport {
  if (instance) return instance
  instance = createTransport({
    send: async (endpoint, message) =>
      (await PrivateBluetoothSdkModule.transportSend(endpoint, JSON.stringify(message))) as {link: Link},
    async sendFile(endpoint, file, onProgress) {
      const subscription = onProgress
        ? PrivateBluetoothSdkModule.addListener("transport_file_progress", (event) => {
            if (event.endpoint === endpoint && event.name === file.name) onProgress(event.sent, event.total)
          })
        : null
      try {
        return (await PrivateBluetoothSdkModule.transportSendFile(
          endpoint,
          file.path,
          file.name,
          file.size,
          file.sha256,
          file.needsFastLink ?? false,
        )) as {link: Link}
      } finally {
        subscription?.remove()
      }
    },
    routes: (endpoint: Endpoint) =>
      JSON.parse(PrivateBluetoothSdkModule.transportRoutes(endpoint)) as {messages: Link[]; files: Link[]},
  })
  return instance
}
