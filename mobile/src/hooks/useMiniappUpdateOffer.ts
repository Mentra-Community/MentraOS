import {useCallback, useSyncExternalStore} from "react"
import {engine, type RunningUpdateOffer} from "@mentra/engine"

const subscribe = (onChange: () => void) => engine.miniapps.onUpdateOffersChanged(onChange)

/** The update offered for a running miniapp (`engine.miniapps.updateOffer`), or null; null without a package. */
export function useMiniappUpdateOffer(packageName: string | undefined): RunningUpdateOffer | null {
  // A new object each read would re-render forever: compare by version.
  const read = useCallback(
    () => (packageName ? engine.miniapps.updateOffer(packageName)?.version ?? null : null),
    [packageName],
  )
  const version = useSyncExternalStore(subscribe, read, read)
  return packageName && version ? {packageName, version} : null
}
