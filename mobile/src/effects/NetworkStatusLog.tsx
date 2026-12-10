import NetInfo, {type NetInfoState} from "@react-native-community/netinfo"
import {useEffect} from "react"

/**
 * One line per change in the phone's own network, so a report shows whether a
 * cloud outage was the phone's connection (no SSID or carrier: those identify places).
 */
export function describeNetwork(state: NetInfoState): string {
  const parts: string[] = [state.type]
  if (state.type === "cellular" && state.details?.cellularGeneration) parts.push(state.details.cellularGeneration)
  if (state.type === "wifi" && state.details?.strength != null) parts.push(`strength=${state.details.strength}`)
  parts.push(state.isConnected ? "connected" : "disconnected")
  parts.push(`internet=${state.isInternetReachable == null ? "unknown" : state.isInternetReachable ? "yes" : "no"}`)
  return `NETWORK: ${parts.join(" ")}`
}

export function NetworkStatusLog() {
  useEffect(() => {
    let last: string | undefined
    return NetInfo.addEventListener((state) => {
      const line = describeNetwork(state)
      if (line === last) return
      last = line
      console.log(line)
    })
  }, [])
  return null
}
