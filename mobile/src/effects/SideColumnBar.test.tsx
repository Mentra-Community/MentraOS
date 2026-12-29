/**
 * The side column's controls as the system's bar gets them: the focused screen's Back, or an open miniapp's controls,
 * and each press back to whoever registered it.
 */
import {act, render} from "@testing-library/react-native"
import type {SideColumnBarViewProps} from "@mentra/crust"

import {useSideColumnStore} from "@/stores/sideColumn"

import {SideColumnBar} from "./SideColumnBar"

let mockBar: SideColumnBarViewProps | null = null
jest.mock("@mentra/crust", () => ({
  SideColumnBarView: (props: SideColumnBarViewProps) => {
    mockBar = props
    return null
  },
}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@mentra/engine-host-internal", () => ({}))

const screen = {}
const miniapp = {}
const settingsScreen = {}

afterEach(() =>
  act(() => {
    const store = useSideColumnStore.getState()
    for (const owner of [screen, miniapp, settingsScreen]) {
      store.setBack(owner, null)
      store.setCapsule(owner, null)
    }
    store.setEdge(null)
  }),
)

const press = (id: string) => mockBar?.onPressItem?.({nativeEvent: {id}} as never)

test("a screen's Back alone: the column shows it, and a press goes to its Header", () => {
  const back = jest.fn()
  render(<SideColumnBar />)
  act(() => useSideColumnStore.getState().setBack(screen, {onPress: back, over: false}))
  expect(mockBar?.back).toMatchObject({id: "back", symbol: "chevron.backward", testID: "navigation.back"})
  expect(mockBar?.groups).toEqual([])
  press("back")
  expect(back).toHaveBeenCalledTimes(1)
})

test("an open miniapp over a screen: its own controls, and its page's Back rather than the screen's", () => {
  const screenBack = jest.fn()
  const controls = {onMinimize: jest.fn(), onClose: jest.fn(), onAction: jest.fn(), onBack: jest.fn()}
  render(<SideColumnBar />)
  act(() => {
    useSideColumnStore.getState().setBack(screen, {onPress: screenBack, over: false})
    useSideColumnStore.getState().setCapsule(miniapp, {
      ...controls,
      actions: [{id: "settings", icon: "settings", label: "Account and settings"}],
      devBuild: "lastSnapshot",
      covers: true,
    })
  })
  expect(mockBar?.back?.testID).toBe("miniapp.back")
  expect(mockBar?.groups.map((group) => group.items.map((item) => item.testID))).toEqual([
    ["miniapp.close", "miniapp.minimize", "miniapp.action"],
    ["miniapp.devChip"],
  ])
  expect(mockBar?.groups[0].items[2]).toMatchObject({
    id: "action:settings",
    symbol: "gearshape",
    label: "Account and settings",
  })
  expect(mockBar?.groups[1].items[0]).toMatchObject({enabled: false, label: "navigation:devBuildLastSnapshot"})

  press("back")
  press("minimize")
  press("close")
  press("action:settings")
  expect(controls.onBack).toHaveBeenCalledTimes(1)
  expect(controls.onMinimize).toHaveBeenCalledTimes(1)
  expect(controls.onClose).toHaveBeenCalledTimes(1)
  expect(controls.onAction).toHaveBeenCalledWith("settings")
  expect(screenBack).not.toHaveBeenCalled()

  // At its page's root, it has no Back: the hidden screen's isn't shown in its place.
  act(() => useSideColumnStore.getState().setCapsule(miniapp, {...controls, onBack: null, covers: true}))
  expect(mockBar?.back).toBeNull()
})

test("a miniapp's actions follow minimize in its order, and the glasses' icon after them while they reconnect", () => {
  const controls = {onMinimize: jest.fn(), onClose: jest.fn(), onAction: jest.fn()}
  render(<SideColumnBar />)
  const ids = () => mockBar?.groups.map((group) => group.items.map((item) => item.id))
  act(() => useSideColumnStore.getState().setCapsule(miniapp, {...controls, covers: true}))
  expect(ids()).toEqual([["close", "minimize"]])
  act(() =>
    useSideColumnStore.getState().setCapsule(miniapp, {
      ...controls,
      actions: [
        {id: "search", icon: "search", label: "Search"},
        {id: "help", icon: "help", label: "Help"},
      ],
      glassesReconnecting: true,
      covers: true,
    }),
  )
  expect(ids()).toEqual([["close", "minimize", "action:search", "action:help", "glasses"]])
  expect(mockBar?.groups[0].items.map((item) => item.testID)).toEqual([
    "miniapp.close",
    "miniapp.minimize",
    "miniapp.action",
    "miniapp.action.help",
    "miniapp.glassesReconnecting",
  ])
  expect(mockBar?.groups[0].items[4]).toMatchObject({
    symbol: "eyeglasses.slash",
    label: "navigation:glassesReconnecting",
    enabled: false,
    pulsing: true,
  })
  press("action:help")
  expect(controls.onAction).toHaveBeenCalledWith("help")
})

test("a screen of the app that shows a miniapp's capsule keeps its own Back", () => {
  const back = jest.fn()
  render(<SideColumnBar />)
  act(() => {
    useSideColumnStore.getState().setCapsule(miniapp, {onMinimize: jest.fn(), onClose: jest.fn()})
    useSideColumnStore.getState().setBack(settingsScreen, {onPress: back, over: false})
  })
  expect(mockBar?.back?.testID).toBe("navigation.back")
  press("back")
  expect(back).toHaveBeenCalledTimes(1)
})

test("a screen in a miniapp's host, as Settings' are, keeps its Back over the miniapp's controls", () => {
  const appScreenBack = jest.fn()
  const hostedBack = jest.fn()
  render(<SideColumnBar />)
  act(() => {
    useSideColumnStore.getState().setBack(screen, {onPress: appScreenBack, over: false})
    useSideColumnStore.getState().setCapsule(miniapp, {onMinimize: jest.fn(), onClose: jest.fn(), covers: true})
  })
  expect(mockBar?.back).toBeNull()
  act(() => useSideColumnStore.getState().setBack(settingsScreen, {onPress: hostedBack, over: true}))
  expect(mockBar?.back?.testID).toBe("navigation.back")
  press("back")
  expect(hostedBack).toHaveBeenCalledTimes(1)
  expect(appScreenBack).not.toHaveBeenCalled()
})

test("tells the screens which side the system draws its column on", () => {
  render(<SideColumnBar />)
  act(() => mockBar?.onBarEdge?.({nativeEvent: {edge: "right"}} as never))
  expect(useSideColumnStore.getState().edge).toBe("right")
  act(() => mockBar?.onBarEdge?.({nativeEvent: {edge: null}} as never))
  expect(useSideColumnStore.getState().edge).toBeNull()
})
