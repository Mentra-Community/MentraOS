import {useLocalSearchParams} from "expo-router"
import {createContext, useContext} from "react"

type RouteParams = Record<string, string | undefined>

/**
 * The params of a screen an offline miniapp hosts (`OfflineAppHost`): its screens are on the host's own stack, not
 * expo-router's, so the router's params there are those of the screen under the overlay.
 */
const HostedRouteParamsContext = createContext<RouteParams | null>(null)

export const HostedRouteParamsProvider = HostedRouteParamsContext.Provider

/** A screen's params, whether it is a route of the app's or hosted in an offline miniapp. */
export function useRouteParams<T extends RouteParams>(): Partial<T> {
  const hosted = useContext(HostedRouteParamsContext)
  const routed = useLocalSearchParams<T>()
  return (hosted ?? routed) as Partial<T>
}

// The params an offline miniapp's first screen opens with, set just before it opens: the next host of that package
// takes them.
const launchParams = new Map<string, RouteParams>()

export function setOfflineLaunchParams(packageName: string, params: RouteParams | null) {
  if (params) launchParams.set(packageName, params)
  else launchParams.delete(packageName)
}

/** The params set for `packageName`'s next opening, if any. They stay until `clearOfflineLaunchParams`. */
export function offlineLaunchParams(packageName: string): RouteParams | undefined {
  return launchParams.get(packageName)
}

/** Its host has opened with them: a later opening starts without them. */
export function clearOfflineLaunchParams(packageName: string, params: RouteParams | undefined) {
  if (params && launchParams.get(packageName) === params) launchParams.delete(packageName)
}
