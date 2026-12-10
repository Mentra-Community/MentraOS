/**
 * Where a development build's files may come from (spec, "Miniapps served from a developer's computer").
 *
 * Nothing checks a development build's package name against a domain, so its `miniapp.json`, its ZIP and its console
 * connection must all come from the place the person installed it from:
 *
 * - from a local address (`localhost`, a private address, a `.local` name): anywhere on the local network, over HTTP
 *   or HTTPS (WS or WSS for the console);
 * - from Mentra's dev relay (`mentra dev`, signed in): the same tunnel, over HTTPS (WSS for the console).
 *
 * No other address serves a development build.
 */
import {developmentRelayAddress, isLocalNetworkHost} from "@mentra/cloud-protocol/miniapp-url"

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
  const tunnel = developmentRelayAddress(address)
  return tunnel !== null && developmentRelayAddress(url) === tunnel
}

/** Whether `url` is at Mentra's dev relay: a development build that the phone reaches with its miniapp token. */
export function isDevelopmentRelayUrl(url: string): boolean {
  return developmentRelayAddress(url) !== null
}
