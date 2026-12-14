// The Bluetooth link owner's message channel, for the transport only.
// eslint-disable-next-line no-restricted-imports
import PrivateBluetoothSdkModule from "../../_private/BluetoothSdkModule"
import {isReadyGlassesConnectionStatus} from "../../BluetoothSdk.types"
import {glassesConnection, onGlassesConnection, watchGlassesConnection} from "../../glasses-wifi/connection"
import type {MessageLink} from "./types"

/**
 * Messages over the glasses' Bluetooth link: `MentraLive`, the one owner of that link, carries each
 * frame whole on the channel the glasses offer and hands every frame it receives back here.
 */
export function bluetoothMessageLink(): MessageLink {
  void watchGlassesConnection()
  return {
    name: "bluetooth",
    up: () => isReadyGlassesConnectionStatus(glassesConnection()),
    onChange(listener) {
      let up = isReadyGlassesConnectionStatus(glassesConnection())
      return onGlassesConnection((connection) => {
        const next = isReadyGlassesConnectionStatus(connection)
        if (next === up) return
        up = next
        listener(up)
      })
    },
    async send(frame) {
      if (!(await PrivateBluetoothSdkModule.sendTransportFrame(frame))) throw new Error("the glasses' Bluetooth link didn't take it")
    },
    onFrame(listener) {
      const subscription = PrivateBluetoothSdkModule.addListener("transport_frame", (event) => listener(event.frame))
      return () => subscription.remove()
    },
  }
}
