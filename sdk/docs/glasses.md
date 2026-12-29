# `session.glasses`

Device-state events for the glasses hardware itself. Reports battery level +
charging state, connection status (connected/disconnected, model name), Wi-Fi,
and whether the glasses are worn, with their wear settings.

The phone has its own battery and connection telemetry on `session.phone` —
use this module specifically for what's happening on the glasses.

Source: [mobile/modules/miniapp/src/modules/glasses.ts](../../mobile/modules/miniapp/src/modules/glasses.ts)

---

## Quick start

```ts
import {MiniappSession, createTransport} from "@mentra/miniapp"

const session = new MiniappSession({transport: createTransport()})
await session.connect()

const unsubBattery = session.glasses.onBattery((data) => {
  console.log(`Glasses battery: ${data.level}% (charging=${data.charging})`)
})

const unsubConnection = session.glasses.onConnection((data) => {
  if (data.connected) {
    console.log(`Connected to ${data.modelName ?? "glasses"}`)
  } else {
    console.log("Glasses disconnected")
  }
})

// later
unsubBattery()
unsubConnection()
```

---

## API

### `onBattery(handler)` — `UnsubscribeFn`

Subscribes to the glasses battery stream. Fires whenever the glasses report
a battery-level or charging-state change.

**Handler signature:** `(data: BatteryData) => void`

```ts
interface BatteryData {
  level: number
  charging: boolean
}
```

**Returns:** `UnsubscribeFn` — call to detach.

---

### `onConnection(handler)` — `UnsubscribeFn`

Subscribes to the glasses connection stream. Fires whenever the connected
state flips, and on initial bind once the phone knows.

**Handler signature:** `(data: ConnectionData) => void`

```ts
interface ConnectionData {
  connected: boolean
  modelName?: string
}
```

**Returns:** `UnsubscribeFn` — call to detach.

---

### `onWearState(handler)` — `UnsubscribeFn`

Subscribes to whether the glasses are worn, with their wear settings. Fires
the current value on subscribe and again on every change of the state or of
a setting.

**Handler signature:** `(data: WearData) => void`

```ts
type WearState = "worn" | "not_worn" | "unknown"

interface WearData {
  state: WearState
  wearDetectionEnabled: boolean
  unwornPowerOffEnabled: boolean
  /** As the glasses last reported it; null until they do. */
  unwornPowerOffTimeoutMs: number | null
  timestamp: number
}
```

`state` is `"unknown"` while the glasses are disconnected, on glasses without
a wear sensor (only Mentra Live 1 and 2 have one), before their first report
of a connection, and while the sensor has no confirmed reading. It doesn't
depend on `wearDetectionEnabled`: the sensor runs either way.

Read only. Miniapps can't change these settings; the person does, in the
Mentra App. No permission is needed. A Mentra App older than this stream
accepts the subscription and never fires the handler, so treat "no event" as
"unknown".

**Returns:** `UnsubscribeFn` — call to detach.

---

## Errors

This module has no synchronous throws. Subscriptions return an
`UnsubscribeFn` directly; no permission gate applies.

| Code | Where | Meaning |
| --- | --- | --- |
| — | — | None. |

---

## Wire-level reference

For host implementors — streams this module subscribes to:

| Subscribe | Stream type | Payload |
| --- | --- | --- |
| `onBattery` | `GLASSES_BATTERY` | `BatteryData` |
| `onConnection` | `GLASSES_CONNECTION` | `ConnectionData` |
| `onWifi` | `GLASSES_WIFI` | `WifiData` |
| `onWearState` | `GLASSES_WEAR` (`glasses_wear`) | `WearData`, sent on subscribe and every change |

This module does not emit any request types — it is purely subscription-based.

---

## Tests

_no integration tests yet_
