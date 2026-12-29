import {MINIAPP_OPENED_CHECK_MIN_MS, subscribeRunningMiniappOpened} from "./maintenanceTriggers"

type State = {foregroundedPackage: string | null; apps: Array<{packageName: string; running: boolean}>}

const mockStore = {
  state: {foregroundedPackage: null, apps: []} as State,
  listeners: new Set<(state: State) => void>(),
}

jest.mock("@mentra/engine-host-internal", () => ({
  useAppStatusStore: {
    getState: () => mockStore.state,
    subscribe: (listener: (state: State) => void) => {
      mockStore.listeners.add(listener)
      return () => mockStore.listeners.delete(listener)
    },
  },
}))
jest.mock("@/services/cloudClient", () => ({cloudClient: {isConnected: () => true, onConnectionChange: () => () => {}}}))

function set(next: Partial<State>) {
  mockStore.state = {...mockStore.state, ...next}
  for (const listener of [...mockStore.listeners]) listener(mockStore.state)
}

describe("subscribeRunningMiniappOpened", () => {
  beforeEach(() => {
    mockStore.state = {
      foregroundedPackage: null,
      apps: [
        {packageName: "com.mentra.ai", running: true},
        {packageName: "com.mentra.notes", running: false},
      ],
    }
    mockStore.listeners.clear()
  })

  it("fires when a running miniapp's screen opens, at most once a minute", () => {
    let now = 1_000_000
    const handler = jest.fn()
    const off = subscribeRunningMiniappOpened(handler, () => now)
    set({foregroundedPackage: "com.mentra.ai"})
    expect(handler).toHaveBeenCalledTimes(1)
    // Same screen still in front: nothing.
    set({apps: [...mockStore.state.apps]})
    // Closed and opened again within the minute: throttled.
    set({foregroundedPackage: null})
    set({foregroundedPackage: "com.mentra.ai"})
    expect(handler).toHaveBeenCalledTimes(1)
    now += MINIAPP_OPENED_CHECK_MIN_MS
    set({foregroundedPackage: null})
    set({foregroundedPackage: "com.mentra.ai"})
    expect(handler).toHaveBeenCalledTimes(2)
    off()
  })

  it("not for a miniapp that isn't running: its start checks for its update itself", () => {
    const handler = jest.fn()
    subscribeRunningMiniappOpened(handler, () => 0)
    set({foregroundedPackage: "com.mentra.notes"})
    expect(handler).not.toHaveBeenCalled()
  })
})
