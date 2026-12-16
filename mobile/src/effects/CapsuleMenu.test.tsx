/**
 * The capsule and what a miniapp's page declares for it: its actions as its first buttons on a phone; in a side status
 * column, its controls in the system's bar there (the side column store) and the tabs as a rail at the column's foot.
 */
import {act, fireEvent, render} from "@testing-library/react-native"
import type {MiniappChrome} from "@mentra/engine/miniapp-view"

import {useCapsuleStore} from "@/stores/capsule"
import {columnBack, columnCapsule, useSideColumnStore} from "@/stores/sideColumn"

import CapsuleMenu, {CapsuleOnly} from "./CapsuleMenu"

let mockInsets = {top: 59, bottom: 34, left: 0, right: 0}
jest.mock("@/contexts/SaferAreaContext", () => ({useSaferAreaInsets: () => mockInsets}))
jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({
    theme: {
      colors: {
        foreground: "#111",
        background: "#fff",
        input: "#eee",
        primary_foreground: "#fff",
        muted_foreground: "#777",
      },
      spacing: {s2: 8, s4: 16},
    },
  }),
}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@/components/ui/GlassView", () => ({__esModule: true, default: require("react-native").View}))
jest.mock("@/components/ignite", () => {
  const {Text, View} = require("react-native")
  return {
    Button: View,
    Icon: ({name}: {name: string}) => <View testID={`icon.${name}`} />,
    Text: ({text, tx}: {text?: string; tx?: string}) => <Text>{text ?? tx}</Text>,
  }
})
jest.mock("react-native-gesture-handler", () => ({Pressable: require("react-native").Pressable}))
jest.mock("react-native-svg", () => {
  const {View} = require("react-native")
  return {
    __esModule: true,
    default: ({testID, children}: {testID?: string; children?: unknown}) => <View testID={testID}>{children}</View>,
    Path: () => null,
    Rect: () => null,
    SvgXml: ({xml, color}: {xml: string; color: string}) => (
      <View testID="tab.svg" accessibilityHint={`${color} ${xml}`} />
    ),
  }
})
let mockReconnecting = false
jest.mock("@/components/home/DeviceStatus", () => ({useGlassesReconnecting: () => mockReconnecting}))
jest.mock("lucide-react-native", () => {
  const {View} = require("react-native")
  const glyph = (name: string) => {
    const Glyph = () => <View testID={`glyph.${name}`} />
    Glyph.displayName = name
    return Glyph
  }
  return new Proxy({}, {get: (_target, name: string) => glyph(name)})
})
jest.mock("expo-router", () => ({usePathname: () => "/home"}))
jest.mock("react-native-view-shot", () => ({captureRef: jest.fn()}))
jest.mock("expo-image-manipulator", () => ({}))
jest.mock("expo-file-system", () => ({Directory: class {}, File: class {}, Paths: {}}))
jest.mock("@gorhom/bottom-sheet", () => ({BottomSheetBackdrop: () => null, BottomSheetModal: () => null}))
jest.mock("@/components/home/AppIcon", () => () => null)
jest.mock("@/utils/captureMiniappPreview", () => ({captureMiniappPreview: jest.fn()}))
jest.mock("@/contexts/NavigationHistoryContext", () => ({
  focusEffectPreventBack: jest.fn(),
  useCaptureOnNativeBack: jest.fn(),
}))

const ICON = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/></svg>'
const press = jest.fn()
const minimize = jest.fn()
const close = jest.fn()

function register(chrome?: MiniappChrome) {
  act(() =>
    useCapsuleStore.getState().setActive({
      packageName: "com.mentra.notes",
      viewShotRef: {current: null},
      handleLeftPress: minimize,
      handleRightPress: close,
      chrome,
      onChromePress: press,
    }),
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockInsets = {top: 59, bottom: 34, left: 0, right: 0}
  mockReconnecting = false
  act(() => useCapsuleStore.getState().setActive(null))
})

describe("on a phone", () => {
  test("without an action the capsule is minimize and close, 80 wide", () => {
    register()
    const {getByTestId, queryByTestId} = render(<CapsuleMenu forceShow />)
    expect(queryByTestId("miniapp.action")).toBeNull()
    fireEvent.press(getByTestId("miniapp.minimize"))
    fireEvent.press(getByTestId("miniapp.close"))
    expect(minimize).toHaveBeenCalledWith(true)
    expect(close).toHaveBeenCalledWith(true)
  })

  test("the miniapp's action is the capsule's first button, and a press goes to its page", () => {
    register({back: true, actions: [{id: "settings", icon: "settings", label: "Settings"}], tabs: null})
    const {getByTestId, queryByTestId} = render(<CapsuleMenu forceShow />)
    const action = getByTestId("miniapp.action")
    expect(action.props.accessibilityLabel).toBe("Settings")
    expect(getByTestId("glyph.Settings")).toBeTruthy()
    fireEvent.press(action)
    expect(press).toHaveBeenCalledWith({type: "action", id: "settings"})
    // Back stays the page's own chevron, and tabs its own bar.
    expect(queryByTestId("miniapp.back")).toBeNull()
  })

  test("several actions: the first nearest minimize, each press naming its own", () => {
    register({
      back: false,
      actions: [
        {id: "search", icon: "search", label: "Search"},
        {id: "settings", icon: "settings", label: "Settings"},
      ],
      tabs: null,
    })
    const {getByTestId, getAllByLabelText, UNSAFE_root} = render(<CapsuleMenu forceShow />)
    const labels = UNSAFE_root.findAll(
      (node) => typeof node.props.accessibilityLabel === "string" && !!node.props.onPress,
    ).map((node) => node.props.accessibilityLabel)
    // Left to right: the second action, the first, minimize, close.
    expect([...new Set(labels)]).toEqual([
      "Settings",
      "Search",
      "navigation:minimizeMiniapp",
      "navigation:closeMiniapp",
    ])
    expect(getAllByLabelText("Search").length).toBeGreaterThan(0)
    fireEvent.press(getByTestId("miniapp.action.settings"))
    expect(press).toHaveBeenLastCalledWith({type: "action", id: "settings"})
    fireEvent.press(getByTestId("miniapp.action"))
    expect(press).toHaveBeenLastCalledWith({type: "action", id: "search"})
  })

  test("while the glasses reconnect, a gray arc goes round it and their crossed-out icon is in it", () => {
    mockReconnecting = true
    register({back: false, actions: [{id: "settings", icon: "settings", label: "Settings"}], tabs: null})
    const view = render(<CapsuleMenu forceShow />)
    expect(view.getByTestId("miniapp.capsule.reconnecting")).toBeTruthy()
    expect(view.getByTestId("miniapp.glassesReconnecting").props.accessibilityLabel).toBe(
      "navigation:glassesReconnecting",
    )
    expect(view.getByTestId("glyph.Glasses")).toBeTruthy()
    mockReconnecting = false
    view.rerender(<CapsuleMenu forceShow={true} />)
    expect(view.queryByTestId("miniapp.capsule.reconnecting")).toBeNull()
  })

  test("an account's action shows its initials", () => {
    register({back: false, actions: [{id: "0", icon: "account", label: "Account", avatar: "SG"}], tabs: null})
    const {getByText, queryByTestId} = render(<CapsuleMenu forceShow />)
    expect(getByText("SG")).toBeTruthy()
    expect(queryByTestId("glyph.UserRound")).toBeNull()
  })

  test("draws no tab rail", () => {
    register({
      back: false,
      actions: [],
      tabs: {
        value: "a",
        items: [
          {id: "a", label: "A"},
          {id: "b", label: "B"},
        ],
      },
    })
    expect(render(<CapsuleMenu forceShow />).queryByTestId("miniapp.tab.a")).toBeNull()
  })
})

describe("in a side status column", () => {
  // iPhone Duo folded: the system draws its column on the right.
  beforeEach(() => act(() => useSideColumnStore.getState().setEdge("right")))
  afterEach(() => act(() => useSideColumnStore.getState().setEdge(null)))
  const column = () => columnCapsule(useSideColumnStore.getState())

  test("gives the system's bar minimize, close, Back, the actions and the glasses' state, and draws none itself", () => {
    mockReconnecting = true
    register({back: true, actions: [{id: "about", icon: "info", label: "About"}], tabs: null})
    const {queryByTestId} = render(<CapsuleMenu forceShow />)
    expect(queryByTestId("miniapp.minimize")).toBeNull()
    expect(queryByTestId("miniapp.action")).toBeNull()
    expect(column()).toMatchObject({
      actions: [{id: "about", icon: "info", label: "About"}],
      glassesReconnecting: true,
      covers: true,
    })
    expect(queryByTestId("miniapp.capsule.reconnecting")).toBeNull()
    // An open miniapp is over the app's screens: the column's Back is its page's.
    expect(columnBack(useSideColumnStore.getState())?.of).toBe("miniapp")
    columnBack(useSideColumnStore.getState())?.onPress()
    expect(press).toHaveBeenLastCalledWith({type: "back"})
    column()?.onAction?.("about")
    expect(press).toHaveBeenLastCalledWith({type: "action", id: "about"})
    column()?.onMinimize()
    expect(minimize).toHaveBeenCalledWith(true)
    column()?.onClose()
    expect(close).toHaveBeenCalledWith(true)
  })

  test("follows the page: no Back while it has nowhere to go back to", () => {
    register({back: true, actions: [], tabs: null})
    render(<CapsuleMenu forceShow />)
    expect(column()?.onBack).toBeTruthy()
    register({back: false, actions: [], tabs: null})
    expect(column()?.onBack).toBeNull()
  })

  test("takes its controls out of the column when it goes", () => {
    register()
    const {unmount} = render(<CapsuleMenu forceShow />)
    expect(column()).not.toBeNull()
    unmount()
    expect(column()).toBeNull()
  })

  test("a link's capsule shows in the column until the miniapp's own takes over; a zoom's picture of it shows none", () => {
    const cancel = jest.fn()
    const zoom = render(<CapsuleOnly onClose={() => {}} onMinimize={() => {}} decorative />)
    expect(column()).toBeNull()
    zoom.unmount()

    const link = render(<CapsuleOnly onClose={cancel} onMinimize={cancel} />)
    column()?.onClose()
    expect(cancel).toHaveBeenCalledTimes(1)
    register({back: false, actions: [{id: "settings", icon: "settings", label: "Settings"}], tabs: null})
    const own = render(<CapsuleMenu forceShow />)
    expect(column()?.actions).toMatchObject([{label: "Settings"}])
    // The link's splash closes over the miniapp's own: its capsule stays.
    link.unmount()
    expect(column()?.actions).toMatchObject([{label: "Settings"}])
    own.unmount()
  })

  test("the tabs are a rail: each draws its own icon, the selected one in the miniapp's colour", () => {
    register({
      back: false,
      actions: [],
      tabs: {
        value: "notes",
        tint: "rgb(220, 38, 38)",
        items: [
          {id: "notes", label: "Notes", icon: ICON},
          {id: "search", label: "Search"},
        ],
      },
    })
    const {getByTestId, getByText} = render(<CapsuleMenu forceShow />)
    const notes = getByTestId("miniapp.tab.notes")
    expect(notes.props.accessibilityState).toMatchObject({selected: true})
    expect(getByTestId("tab.svg").props.accessibilityHint).toBe(`#ffffff ${ICON}`)
    // A tab with no icon shows its label's first letter.
    expect(getByText("S")).toBeTruthy()
    fireEvent.press(getByTestId("miniapp.tab.search"))
    expect(press).toHaveBeenLastCalledWith({type: "tab", id: "search"})
  })
})
