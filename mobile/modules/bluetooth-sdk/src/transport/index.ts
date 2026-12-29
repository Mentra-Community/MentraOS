/**
 * `@mentra/bluetooth-sdk/transport`: the glasses messages (design_docs/platform/connectivity/
 * glasses-messages). Features send events and requests to a node on the glasses (`asg`, `bes`) and
 * hear its events; the transport picks the link. Features never reach a link themselves.
 *
 * Everything goes through the native SDK's transport, the one every app has, with or without
 * JavaScript: it picks the link, waits for one, acknowledges, retries and times requests out.
 * Messages go over Bluetooth, then Wi-Fi; files to the ASG client over Wi-Fi, and the BES firmware
 * to the BES over the BES update channel. On glasses that don't serve the transport (Mentra Live),
 * everything fails at once with `GlassesError` `unreachable`.
 */
// eslint-disable-next-line no-restricted-imports
import PrivateBluetoothSdkModule from "../_private/BluetoothSdkModule"
import type {MessageType} from "./messageType"
import {createTransport, type Body, type Link, type Node, type Transport} from "./transport"

export type {MessageType} from "./messageType"
export {
  GlassesError,
  REQUEST_TIMEOUT_MS,
  type Body,
  type GlassesEvent,
  type IncomingFile,
  type Link,
  type MessageOptions,
  type Node,
  type OutgoingFile,
  type Reply,
  type RequestOptions,
  type Transport,
} from "./transport"

let instance: Transport | null = null
let nextProgressTag = 0

const parse = (text: string): Body => {
  const value: unknown = JSON.parse(text)
  return value && typeof value === "object" ? (value as Body) : {}
}

/** The app's one transport to the connected glasses, made on first use. */
export function glassesTransport(): Transport {
  if (instance) return instance
  instance = createTransport({
    send: async (to, type, body, options) =>
      (await PrivateBluetoothSdkModule.transportSend(to, type, JSON.stringify(body), JSON.stringify(options))) as {
        link: Link
      },
    async request(to, type, body, options, timeoutMs, onProgress) {
      const tag = `p${++nextProgressTag}`
      const subscription = PrivateBluetoothSdkModule.addListener("transport_event", (event) => {
        if (event.progressOf === tag) onProgress(parse(event.body))
      })
      try {
        return parse(
          await PrivateBluetoothSdkModule.transportRequest(
            to,
            type,
            JSON.stringify(body),
            JSON.stringify(options),
            timeoutMs,
            tag,
          ),
        )
      } finally {
        subscription.remove()
      }
    },
    on(listener) {
      const subscription = PrivateBluetoothSdkModule.addListener("transport_event", (event) => {
        if (event.progressOf === undefined)
          listener({from: event.from as Node, type: event.type as MessageType, body: parse(event.body)})
      })
      return () => subscription.remove()
    },
    onSession(listener) {
      const subscription = PrivateBluetoothSdkModule.addListener("transport_session", (event) =>
        listener(event.node as Node),
      )
      return () => subscription.remove()
    },
    async sendFile(to, file, onProgress) {
      const subscription = onProgress
        ? PrivateBluetoothSdkModule.addListener("transport_file_progress", (event) => {
            if (event.endpoint === to && event.name === file.name) onProgress(event.sent, event.total)
          })
        : null
      try {
        return (await PrivateBluetoothSdkModule.transportSendFile(
          to,
          file.path,
          file.name,
          file.size,
          file.sha256,
          file.needsFastLink ?? false,
          file.offset ?? 0,
          file.length ?? file.size - (file.offset ?? 0),
        )) as {link: Link}
      } finally {
        subscription?.remove()
      }
    },
    onFile(listener) {
      const subscription = PrivateBluetoothSdkModule.addListener("transport_file", (event) =>
        listener({
          ...event,
          path: event.path ?? undefined,
          sha256: event.sha256 ?? undefined,
        }),
      )
      return () => subscription.remove()
    },
    routes: (to: Node) =>
      JSON.parse(PrivateBluetoothSdkModule.transportRoutes(to)) as {messages: Link[]; files: Link[]},
  })
  return instance
}
