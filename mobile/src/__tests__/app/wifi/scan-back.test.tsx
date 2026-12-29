import {render} from "@testing-library/react-native"
import {engine} from "@mentra/engine"
import {BackHandler, Platform} from "react-native"

import WifiScanScreen from "@/app/wifi/scan"

// Wi-Fi Networks opened from Settings: Android's Back, like the page's arrow, returns to the Settings miniapp.

let mockParams: Record<string, string> = {}
const mockNav = {
  push: jest.fn(),
  goBack: jest.fn(),
  getPreviousRoute: jest.fn(() => "/home"),
  incPreventBack: jest.fn(),
  decPreventBack: jest.fn(),
  setAndroidBackFn: jest.fn(),
  clearHistoryAndGoHome: jest.fn(),
}
let mockHeaderBack: (() => void) | undefined

jest.mock("expo-router", () => ({
  useLocalSearchParams: () => mockParams,
  // Focus once, as the page gaining focus does.
  useFocusEffect: (effect: () => void) => require("react").useEffect(effect, []),
}))
jest.mock("@/stores/navigation", () => ({useNavigationStore: {getState: () => mockNav}}))
const mockPushPrevious = jest.fn()
jest.mock("@/contexts/NavigationHistoryContext", () => ({usePushPrevious: () => mockPushPrevious}))
jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: {colors: {}, spacing: require("@/theme/spacing").spacing}, themed: () => ({})}),
}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@/utils/AlertUtils", () => ({__esModule: true, default: jest.fn()}))
jest.mock("@/utils/wifi/WifiCredentialsService", () => ({
  __esModule: true,
  default: {getAllCredentials: () => [], getPassword: () => undefined},
}))
jest.mock("react-native-toast-message", () => ({__esModule: true, default: {show: jest.fn()}}))
jest.mock("@/components/icons/WifiIcon", () => ({WifiIcon: () => null}))
jest.mock("@/components/icons/WifiLockedIcon", () => ({WifiLockedIcon: () => null}))
jest.mock("@/components/icons/WifiUnlockedIcon", () => ({WifiUnlockedIcon: () => null}))
jest.mock("@/components/ui/Badge", () => ({Badge: () => null}))
jest.mock("@/components/ui", () => ({Group: () => null}))
jest.mock("@/components/ignite", () => {
  const {View} = require("react-native")
  return {
    Screen: View,
    Text: () => null,
    Button: () => null,
    Header: ({onLeftPress}: {onLeftPress?: () => void}) => {
      mockHeaderBack = onLeftPress
      return null
    },
  }
})

beforeEach(() => {
  jest.clearAllMocks()
  mockHeaderBack = undefined
  jest.replaceProperty(Platform, "OS", "android")
  hardwareBack = jest.spyOn(BackHandler, "addEventListener").mockReturnValue({remove: jest.fn()})
  ;(engine.glasses.wifi.status as jest.Mock).mockReturnValue({state: "disconnected"})
  ;(engine.miniapps as unknown as {setForeground: jest.Mock}).setForeground = jest.fn(() => Promise.resolve())
})

/** Android's Back as the system delivers it: the page's own listener, when it has one. */
let hardwareBack: jest.SpyInstance
const pressAndroidBack = () => (hardwareBack.mock.calls.at(-1)![1] as () => boolean)()

afterEach(() => jest.restoreAllMocks())

test("opened from Settings: Android's Back returns to the Settings miniapp, as the arrow does", () => {
  mockParams = {backToMiniapp: "com.mentra.settings"}
  const screen = render(<WifiScanScreen />)

  // The page listens for Android's Back itself: the app's own handling would be a plain goBack(), which lands on Home.
  expect(hardwareBack).toHaveBeenCalledWith("hardwareBackPress", expect.any(Function))
  expect(pressAndroidBack()).toBe(true)
  expect(mockNav.clearHistoryAndGoHome).toHaveBeenCalledTimes(1)
  expect(engine.miniapps.setForeground).toHaveBeenCalledWith("com.mentra.settings")
  expect(mockNav.goBack).not.toHaveBeenCalled()

  mockHeaderBack!()
  expect(mockNav.clearHistoryAndGoHome).toHaveBeenCalledTimes(2)
  screen.unmount()
})

test("opened from Home: Back stays the router's own", () => {
  mockParams = {}
  const screen = render(<WifiScanScreen />)

  expect(hardwareBack).not.toHaveBeenCalled()
  expect(mockNav.incPreventBack).not.toHaveBeenCalled()
  mockHeaderBack!()
  expect(mockNav.goBack).toHaveBeenCalledTimes(1)
  expect(mockNav.clearHistoryAndGoHome).not.toHaveBeenCalled()
  screen.unmount()
})
