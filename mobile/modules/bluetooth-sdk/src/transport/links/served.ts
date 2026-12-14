// Whether the connected glasses serve the transport, for its links to the ASG client.
// eslint-disable-next-line no-restricted-imports
import PrivateBluetoothSdkModule from "../../_private/BluetoothSdkModule"

/**
 * The glasses' ASG client serves the transport when its `version_info` carries
 * `transport_version` 1 or more: Mentra Live 2's does, Mentra Live's doesn't. The Wi-Fi file link
 * to the ASG client is up only for glasses that serve it, so it never posts to `/transport/file`
 * on glasses without one.
 */

let version = 0
let started = false
const listeners = new Set<(served: boolean) => void>()

function set(next: number | undefined): void {
  // Absent means unknown, not 0: glasses that didn't say keep the last word.
  if (typeof next !== "number") return
  const was = version >= 1
  version = next
  if (was === version >= 1) return
  for (const listener of listeners) listener(!was)
}

function watch(): void {
  if (started) return
  started = true
  let heard = false
  PrivateBluetoothSdkModule.onGlassesStatus((changed) => {
    if (!("transportVersion" in changed)) return
    heard = true
    set(changed.transportVersion)
  })
  void PrivateBluetoothSdkModule.getGlassesStatus().then(
    (status) => {
      // A change heard while the read was on its way is newer than the read.
      if (!heard) set(status?.transportVersion)
    },
    () => undefined,
  )
}

export function transportServed(): boolean {
  watch()
  return version >= 1
}

export function onTransportServed(listener: (served: boolean) => void): () => void {
  watch()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** A link's `up` and `onChange` that are up only while the glasses also serve the transport. */
export function whileServed(
  up: () => boolean,
  onChange: (listener: (up: boolean) => void) => () => void,
): {up: () => boolean; onChange: (listener: (up: boolean) => void) => () => void} {
  const gated = () => up() && transportServed()
  return {
    up: gated,
    onChange(listener) {
      let last = gated()
      const check = () => {
        const next = gated()
        if (next === last) return
        last = next
        listener(next)
      }
      const offLink = onChange(check)
      const offServed = onTransportServed(check)
      return () => {
        offLink()
        offServed()
      }
    },
  }
}
