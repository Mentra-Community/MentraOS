/**
 * The capsule and what a miniapp's page declares for it: the action as its first button on a phone; in a side status
 * column, Back and the action as round buttons under it and the tabs as a rail at the column's foot.
 */
import {act, fireEvent, render} from "@testing-library/react-native"
import type {MiniappChrome} from "@mentra/engine/miniapp-view"

import {useCapsuleStore} from "@/stores/capsule"
import {useSideColumnStore} from "@/stores/sideColumn"

import CapsuleMenu from "./CapsuleMenu"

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
jest.mock("react-native-svg", () => ({
  SvgXml: ({xml, color}: {xml: string; color: string}) => {
    const {View} = require("react-native")
    return <View testID="tab.svg" accessibilityHint={`${color} ${xml}`} />
  },
}))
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
    register({back: true, action: {icon: "settings", label: "Settings"}, tabs: null})
    const {getByTestId, queryByTestId} = render(<CapsuleMenu forceShow />)
    const action = getByTestId("miniapp.action")
    expect(action.props.accessibilityLabel).toBe("Settings")
    expect(getByTestId("glyph.Settings")).toBeTruthy()
    fireEvent.press(action)
    expect(press).toHaveBeenCalledWith({type: "action"})
    // Back stays the page's own chevron, and tabs its own bar.
    expect(queryByTestId("miniapp.back")).toBeNull()
  })

  test("an account's action shows its initials", () => {
    register({back: false, action: {icon: "account", label: "Account", avatar: "SG"}, tabs: null})
    const {getByText, queryByTestId} = render(<CapsuleMenu forceShow />)
    expect(getByText("SG")).toBeTruthy()
    expect(queryByTestId("glyph.UserRound")).toBeNull()
  })

  test("draws no tab rail", () => {
    register({
      back: false,
      action: null,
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
  // iPhone Duo folded.
  beforeEach(() => (mockInsets = {top: 0, bottom: 20, left: 0, right: 84}))

  test("Back and the action are round buttons under the capsule", () => {
    register({back: true, action: {icon: "info", label: "About"}, tabs: null})
    const {getByTestId} = render(<CapsuleMenu forceShow />)
    fireEvent.press(getByTestId("miniapp.back"))
    expect(press).toHaveBeenLastCalledWith({type: "back"})
    fireEvent.press(getByTestId("miniapp.action"))
    expect(press).toHaveBeenLastCalledWith({type: "action"})
    expect(getByTestId("miniapp.minimize")).toBeTruthy()
    expect(getByTestId("miniapp.close")).toBeTruthy()
  })

  test("the tabs are a rail: each draws its own icon, the selected one in the miniapp's colour", () => {
    register({
      back: false,
      action: null,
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

  test("says a capsule is in the column while it is drawn, so a screen's own Back goes under it", () => {
    register()
    const {unmount} = render(<CapsuleMenu forceShow />)
    expect(useSideColumnStore.getState().capsules).toBe(1)
    unmount()
    expect(useSideColumnStore.getState().capsules).toBe(0)
  })
})
