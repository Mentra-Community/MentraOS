/**
 * Where a development build's files may come from (spec, "Miniapps served from a developer's computer").
 *
 * Nothing checks a development build's package name against a domain, so its `miniapp.json`, its ZIP and its console
 * connection must all come from the place the person installed it from:
 *
 * - from a local address (`localhost`, a private address, a `.local` name): anywhere on the local network, over HTTP
 *   or HTTPS (WS or WSS for the console);
 * - from an HTTPS address (`mentra dev` behind an HTTPS proxy, such as `tailscale serve`): that same host, over HTTPS
 *   (WSS for the console).
 */
import {isLocalNetworkHost} from "@mentra/cloud-protocol/miniapp-url"

/** Whether `url` is a file or console connection a development build installed from `address` may use. */
export function isDevelopmentBuildUrl(url: string, address: string): boolean {
  let from: URL
  let target: URL
  try {
    from = new URL(address)
    target = new URL(url)
  } catch {
    return false
  }
  if (isLocalNetworkHost(from.hostname)) {
    return ["http:", "https:", "ws:", "wss:"].includes(target.protocol) && isLocalNetworkHost(target.hostname)
  }
  return (
    from.protocol === "https:" &&
    (target.protocol === "https:" || target.protocol === "wss:") &&
    target.hostname.toLowerCase() === from.hostname.toLowerCase()
  )
}
