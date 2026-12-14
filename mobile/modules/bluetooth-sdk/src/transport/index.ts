/**
 * `@mentra/bluetooth-sdk/transport`: the glasses transport (design_docs/platform/connectivity/
 * glasses-transport). Features send messages and files to an endpoint on the glasses; the
 * transport picks the link. Features never reach a link themselves.
 *
 * Messages go through the native SDK's transport, the one every app has, with or without
 * JavaScript: it numbers, acknowledges and retries them on whichever link is up, and drops
 * repeats. The glasses' messages arrive through the SDK's own events, as every glasses message
 * does. On glasses that don't serve the transport (Mentra Live), a send fails at once with
 * `NoRouteError`.
 *
 * Files to the ASG client go over Wi-Fi, to glasses that announce the transport
 * (`transport_version`); files to the BES updater go over the BES update channel.
 */
// eslint-disable-next-line no-restricted-imports
import PrivateBluetoothSdkModule from "../_private/BluetoothSdkModule"
import {besUpdateFileLink} from "./links/besUpdate"
import type {Link} from "./links/types"
import {wifiFileLink} from "./links/wifi"
import {createTransport, type Transport} from "./transport"

export type {IncomingFile, Link, OutgoingFile} from "./links/types"
export {NoRouteError, type Endpoint, type GlassesMessage, type Reply, type Transport} from "./transport"

let instance: Transport | null = null

/** The app's one transport to the connected glasses, made on first use. */
export function glassesTransport(): Transport {
  if (instance) return instance
  instance = createTransport(
    {files: {"asg": [wifiFileLink()], "bes-updater": [besUpdateFileLink()]}},
    {
      send: async (endpoint, message) =>
        (await PrivateBluetoothSdkModule.transportSend(endpoint, JSON.stringify(message))) as {link: Link},
      routes: (endpoint) => JSON.parse(PrivateBluetoothSdkModule.transportRoutes(endpoint)) as Link[],
    },
  )
  return instance
}
