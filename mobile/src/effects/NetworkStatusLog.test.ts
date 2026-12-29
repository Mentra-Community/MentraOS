import type {NetInfoState} from "@react-native-community/netinfo"

import {describeNetwork} from "@/effects/NetworkStatusLog"

const state = (partial: object) => partial as unknown as NetInfoState

describe("describeNetwork", () => {
  it("names cellular generation and reachability", () => {
    expect(
      describeNetwork(
        state({type: "cellular", isConnected: true, isInternetReachable: true, details: {cellularGeneration: "5g"}}),
      ),
    ).toBe("NETWORK: cellular 5g connected internet=yes")
  })

  it("gives Wi-Fi strength when the OS reports it, and an unchecked reachability as unknown", () => {
    expect(
      describeNetwork(state({type: "wifi", isConnected: true, isInternetReachable: null, details: {strength: 72}})),
    ).toBe("NETWORK: wifi strength=72 connected internet=unknown")
  })

  it("reports no connection", () => {
    expect(describeNetwork(state({type: "none", isConnected: false, isInternetReachable: false, details: null}))).toBe(
      "NETWORK: none disconnected internet=no",
    )
  })
})
