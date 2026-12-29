/**
 * @fileoverview The Back, action and tabs the page has declared, for the SDK's own components to draw when the host
 * doesn't.
 */
import {useSyncExternalStore} from "react"

import {getChrome, hostDrawsChrome, subscribeChrome, type ChromeState} from "../chrome"

const NOTHING: ChromeState = {back: null, actions: null, tabs: null}

/** Everything the page declares now. */
export function useChrome(): ChromeState {
  return useSyncExternalStore(subscribeChrome, getChrome, () => NOTHING)
}

/** Whether the host draws what the page declares. Fixed for the life of the page. */
export function useHostDrawsChrome(): boolean {
  return hostDrawsChrome()
}
