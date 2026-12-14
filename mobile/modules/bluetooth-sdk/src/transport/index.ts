/**
 * `@mentra/bluetooth-sdk/transport`: the glasses transport (design_docs/platform/connectivity/
 * glasses-transport). Features send messages and files to an endpoint on the glasses; the
 * transport picks the link, retries a message nobody acknowledged on whichever link is up, and
 * drops repeats. Features never reach a link themselves.
 *
 * Messages to the ASG client go over Bluetooth when it's up, then over a WebSocket on the glasses
 * Wi-Fi link; files go over Wi-Fi. Files to the BES updater go over the BES update channel. The
 * glasses must speak the transport's envelope: Mentra Live 2's ASG client does, Mentra Live's
 * features keep their own paths.
 */
import {besUpdateFileLink} from "./links/besUpdate"
import {bluetoothMessageLink} from "./links/bluetooth"
import {wifiFileLink, wifiMessageLink} from "./links/wifi"
import {createTransport, type Transport} from "./transport"

export {TRANSPORT_VERSION, type Endpoint, type GlassesMessage} from "./envelope"
export type {IncomingFile, Link, OutgoingFile} from "./links/types"
export {NoRouteError, type IncomingMessage, type Reply, type Transport} from "./transport"

let instance: Transport | null = null

/** The app's one transport to the connected glasses, made on first use. */
export function glassesTransport(): Transport {
  if (instance) return instance
  const bluetooth = bluetoothMessageLink()
  instance = createTransport({
    messages: {"asg": [bluetooth, wifiMessageLink()], "bes-updater": []},
    files: {
      "asg": [wifiFileLink()],
      "bes-updater": [besUpdateFileLink(bluetooth.up, bluetooth.onChange)],
    },
  })
  return instance
}
