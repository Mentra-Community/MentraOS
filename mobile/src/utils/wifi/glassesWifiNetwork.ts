import {DeviceTypes, getModelCapabilities} from "@mentra/engine"

/**
 * Whether the Mentra App lets the person choose a Wi-Fi network for these glasses to join: the
 * Wi-Fi Networks screens (`/wifi/scan`) and every way into them, except the debug settings' row,
 * which always opens them. Mentra Live 2 has none: it reaches
 * the phone over its own fast link and updates over it. Mentra Live 1 keeps them, because new pairs
 * arrive on software that can update only over a Wi-Fi network. The Bluetooth SDK's own command
 * that joins the glasses to a network is not affected.
 */
export function canSetGlassesWifiNetwork(model: string | null | undefined): boolean {
  if (!model || model === DeviceTypes.LIVE_2) return false
  return getModelCapabilities(model as DeviceTypes).hasWifi
}
