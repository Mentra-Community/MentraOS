import {fireEvent, render, screen} from "@testing-library/react-native"
import {engine, SETTINGS} from "@mentra/engine"
import {useSettingsStore} from "@mentra/engine-host-internal"

import MainSettingsPage from "@/app/miniapps/settings/main"

// The order of the main Settings page, with the real glasses section: the glasses' name (or the offer to pair some)
// first, their settings under it with no heading, then Workspace, App settings, Advanced settings, Account settings.

const mockPush = jest.fn()
let mockWorkspace: {name: string} | null = {name: "Ridgeline Field Services"}
let mockRemovedFrom: {workspaceId: string; name: string; left: boolean} | null = null

jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => {
    const theme = {colors: {}, spacing: require("@/theme/spacing").spacing}
    return {theme, themed: (style: (value: typeof theme) => unknown) => style(theme)}
  },
}))
jest.mock("@/services/deployment", () => ({
  useDeployment: () => ({activeDeployment: {kind: "consumer"}}),
  deploymentStore: {getActive: () => ({kind: "consumer"})},
}))
jest.mock("@/services/deployment/miniappDevelopmentPolicy", () => ({isMiniappDevelopmentAllowed: () => true}))
jest.mock("@/services/fleet/myWorkspace", () => ({
  refreshMyWorkspace: jest.fn(),
  useMyWorkspaceStore: (
    select: (state: {workspace: typeof mockWorkspace; removedFrom: typeof mockRemovedFrom}) => unknown,
  ) => select({workspace: mockWorkspace, removedFrom: mockRemovedFrom}),
}))
jest.mock("@/stores/navigation", () => ({
  useNavigationStore: {getState: () => ({goBack: jest.fn(), push: mockPush, clearHistoryAndGoHome: jest.fn()})},
}))
jest.mock("@/stores/capsule", () => ({useCapsuleStore: {}, useRegisterCapsule: jest.fn()}))
jest.mock("@/contexts/ModalContext", () => ({showAlert: jest.fn()}))
jest.mock("@/utils/AlertUtils", () => ({showAlert: jest.fn()}))
jest.mock("@/utils/PermissionsUtils", () => ({checkConnectivityRequirementsUI: jest.fn()}))
jest.mock("@/utils/pairing/iosStaleBond", () => ({askToForgetIosPairing: jest.fn()}))
jest.mock("@/utils/pairing/unpairSavedGlasses", () => ({unpairSavedGlasses: jest.fn()}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@/i18n/translate", () => ({translate: (key: string) => key}))
jest.mock("expo-router/react-navigation", () => ({useFocusEffect: jest.fn()}))
jest.mock("react-native-gesture-handler", () => ({ScrollView: require("react-native").ScrollView}))
jest.mock("@/components/dev/VersionInfo", () => ({
  VersionInfo: () => {
    const {Text} = require("react-native")
    return <Text>Version</Text>
  },
}))
jest.mock("@/components/ui/GlassView", () => ({__esModule: true, default: require("react-native").View}))
jest.mock("@/components/ui/Spacer", () => ({Spacer: () => null}))
jest.mock("@/components/settings/Ar99OtaModal", () => ({Ar99OtaModal: () => null}))
jest.mock("@/components/settings/BrightnessSetting", () => ({__esModule: true, default: () => null}))
jest.mock("@/components/glasses/OtaProgressSection", () => ({__esModule: true, default: () => null}))
jest.mock("@/components/ignite", () => {
  const {Pressable, Text, View} = require("react-native")
  return {
    Screen: View,
    Icon: () => null,
    Switch: () => null,
    Text: ({
      tx,
      text,
      children,
      testID,
      accessibilityRole,
    }: {
      tx?: string
      text?: string
      children?: React.ReactNode
      testID?: string
      accessibilityRole?: "header"
    }) => (
      <Text testID={testID} accessibilityRole={accessibilityRole}>
        {tx ?? text ?? children}
      </Text>
    ),
    Button: ({tx, text, onPress, testID}: {tx?: string; text?: string; onPress?: () => void; testID?: string}) => (
      <Pressable accessibilityRole="button" accessibilityLabel={tx ?? text} onPress={onPress} testID={testID}>
        <Text>{tx ?? text}</Text>
      </Pressable>
    ),
  }
})

/** Every text on the page, from the top down. */
const shown = () =>
  screen.UNSAFE_root.findAll((node) => (node.type as unknown) === "Text")
    .map((node) => node.props.children)
    .filter((text): text is string => typeof text === "string")

const HEADINGS = [
  "fleet:settingsGroup",
  "account:appSettings",
  "deviceSettings:advancedSettings",
  "account:accountSettings",
]
const headings = () => shown().filter((text) => HEADINGS.includes(text))

async function glasses(model: string | null, state: "connected" | "disconnected" = "disconnected") {
  await useSettingsStore.getState().resetAllSettingsLocally()
  await useSettingsStore.getState().setSetting(SETTINGS.debug_mode.key, false, false)
  if (model) {
    await useSettingsStore.getState().setSetting(SETTINGS.default_wearable.key, model, false)
    await useSettingsStore.getState().setSetting(SETTINGS.device_name.key, "Mentra_Live_ABCD", false)
  }
  ;(engine.glasses.status as jest.Mock).mockReturnValue({state})
  ;(engine.glasses.info as jest.Mock).mockReturnValue({
    wifi: {state: "disconnected"},
    bluetoothName: model ? "Mentra_Live_ABCD" : undefined,
  })
}

// Each test unmounts the page itself: jest.setup.js clears the pairing identity after a test, which would otherwise
// update the still-mounted Connect glasses button outside act().
beforeEach(() => {
  jest.clearAllMocks()
  mockWorkspace = {name: "Ridgeline Field Services"}
  mockRemovedFrom = null
  ;(engine.pairing.scanning as jest.Mock).mockReturnValue(false)
  engine.pairing.onScanning = jest.fn(() => () => {})
})

test("paired, not connected: the glasses' name and Connect glasses lead, their settings follow with no heading or note", async () => {
  await glasses("Mentra Live")
  render(<MainSettingsPage />)

  expect(screen.getByTestId("settings.glasses.title")).toHaveTextContent("Mentra Live")
  expect(shown()).toEqual([
    "Mentra Live",
    "home:connectGlasses",
    // The glasses settings, straight after: no other heading and no note in between.
    "settings:cameraSettings",
    "deviceSettings:microphone",
    "deviceSettings:wearDetection",
    "deviceSettings:wearDetectionSubtitle",
    "deviceSettings:deviceInformation",
    "deviceSettings:forgetGlasses",
    "fleet:settingsGroup",
    "Ridgeline Field Services",
    "account:appSettings",
    "settings:speechSettings",
    "settings:privacySettings",
    "deviceSettings:advancedSettings",
    "settings:miniappDeveloperSettings",
    "account:accountSettings",
    "settings:profileSettings",
    "settings:feedback",
    "Version",
  ])
  screen.unmount()
})

test("paired and connected: no button, and the connected rows sit under the name", async () => {
  await glasses("Mentra Live", "connected")
  render(<MainSettingsPage />)

  const texts = shown()
  expect(texts[0]).toBe("Mentra Live")
  expect(texts).not.toContain("home:connectGlasses")
  expect(texts.slice(1, texts.indexOf("fleet:settingsGroup"))).toEqual([
    "settings:cameraSettings",
    "deviceSettings:microphone",
    "deviceSettings:wearDetection",
    "deviceSettings:wearDetectionSubtitle",
    "settings:glassesWifiSettings",
    "deviceSettings:deviceInformation",
    "deviceSettings:disconnectGlasses",
    "deviceSettings:forgetGlasses",
  ])
  expect(headings()).toEqual(HEADINGS)

  // Wi-Fi Networks is an app page outside the miniapp: it is told to come back to Settings.
  fireEvent.press(screen.getByText("settings:glassesWifiSettings"))
  expect(mockPush).toHaveBeenCalledWith("/wifi/scan", {backToMiniapp: "com.mentra.settings"})
  screen.unmount()
})

test("Mentra Live 2 connected: no Wi-Fi network row, since it has no network to choose", async () => {
  await glasses("Mentra Live 2", "connected")
  render(<MainSettingsPage />)

  expect(shown()).toContain("settings:cameraSettings")
  expect(shown()).not.toContain("settings:glassesWifiSettings")
  screen.unmount()
})

test("no glasses paired: an offer to pair some takes the glasses' place, with no glasses settings", async () => {
  await glasses(null)
  render(<MainSettingsPage />)

  expect(screen.getByTestId("settings.glasses.title")).toHaveTextContent("deviceSettings:emptyState")
  expect(shown()).toEqual([
    "deviceSettings:emptyState",
    "home:pairGlasses",
    "fleet:settingsGroup",
    "Ridgeline Field Services",
    "account:appSettings",
    "settings:speechSettings",
    "settings:privacySettings",
    "deviceSettings:advancedSettings",
    "settings:miniappDeveloperSettings",
    "account:accountSettings",
    "settings:profileSettings",
    "settings:feedback",
    "Version",
  ])

  fireEvent.press(screen.getByTestId("settings.glasses.pair"))
  expect(mockPush).toHaveBeenCalledWith("/pairing/select-glasses-model")
  screen.unmount()
})

test("without a workspace, App settings follows the glasses directly", async () => {
  mockWorkspace = null
  await glasses("Mentra Live")
  render(<MainSettingsPage />)

  expect(headings()).toEqual(HEADINGS.slice(1))
  const texts = shown()
  expect(texts[texts.indexOf("deviceSettings:forgetGlasses") + 1]).toBe("account:appSettings")
  screen.unmount()
})

test("removed from a workspace and in none: Workspace says so, with nothing to open", async () => {
  mockWorkspace = null
  mockRemovedFrom = {workspaceId: "ws_ridgeline", name: "Ridgeline Field Services", left: false}
  await glasses("Mentra Live")
  render(<MainSettingsPage />)

  expect(headings()).toEqual(HEADINGS)
  const texts = shown()
  expect(texts.slice(texts.indexOf("fleet:settingsGroup"), texts.indexOf("account:appSettings"))).toEqual([
    "fleet:settingsGroup",
    "fleet:removedFrom",
  ])
  expect(screen.getByTestId("settings.removedFrom")).toBeTruthy()
  screen.unmount()
})

test("someone who left their company's workspace reads that they left it", async () => {
  mockWorkspace = null
  mockRemovedFrom = {workspaceId: "ws_ridgeline", name: "Ridgeline Field Services", left: true}
  await glasses("Mentra Live")
  render(<MainSettingsPage />)
  expect(shown()).toContain("fleet:leftWorkspace")
  expect(shown()).not.toContain("fleet:removedFrom")
  screen.unmount()
})
