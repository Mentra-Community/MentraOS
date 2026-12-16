import {fireEvent, render, screen} from "@testing-library/react-native"
import type {ClientApp, OrderMap} from "@mentra/engine"

import {AppsGrid, uninstallableFromHome} from "./AppsGrid"

let mockApps: ClientApp[] = []
let mockPendingPackages = new Set<string>()
// null models a Home layout that has never been saved (storage.load fails).
let mockOrder: OrderMap | null = {}
const mockStart = jest.fn()
const mockPush = jest.fn()
const mockPermissions = jest.fn()
const mockAskPermissions = jest.fn()
const mockAlert = jest.fn()
let mockManaged = new Set<string>()

jest.mock("@mentra/engine", () => ({
  DUMMY_APPLET: {packageName: "@empty", name: ""},
  HardwareType: {EXIST: "EXIST"},
  SETTINGS: {},
  useSetting: () => [false],
  getLastOpenTime: () => 0,
  isDevelopmentApp: (appId: string) => appId.endsWith("@dev") || appId.endsWith("@local"),
  getAppsOrder: () =>
    mockOrder === null ? {is_ok: () => false, error: new Error("missing")} : {is_ok: () => true, value: {...mockOrder}},
  saveAppsOrder: (order: OrderMap) => {
    mockOrder = {...order}
  },
  sortAppsByPackageNamePriority: (a: ClientApp, b: ClientApp) => a.packageName.localeCompare(b.packageName),
  useStart: () => mockStart,
  useStop: () => jest.fn(),
  useSetForeground: () => jest.fn(),
  engine: {
    miniapps: {
      list: () => mockApps,
      setHiddenStatus: (pkg: string, hidden: boolean) => {
        mockApps = mockApps.map((app) => (app.packageName === pkg ? {...app, hidden} : app))
        if (!hidden && mockOrder) delete mockOrder[pkg]
      },
    },
  },
}))
jest.mock("@mentra/engine-host-internal", () => ({hasAssignmentReason: (pkg: string) => mockManaged.has(pkg)}))
jest.mock("@/hooks/useAppsExtras", () => ({
  useForegroundApps: () => mockApps,
  usePendingDefaultPackages: () => mockPendingPackages,
  isPendingDefaultApp: (packageName: string) => mockPendingPackages.has(packageName),
}))
jest.mock("@/hooks/useCachedRemoteImageSource", () => ({warmCachedRemoteImageSources: jest.fn()}))
jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: {colors: {primary_foreground: "white"}, spacing: {s3: 12}}, themed: (value: unknown) => value}),
}))
jest.mock("@/stores/navigation", () => ({useNavigationStore: {getState: () => ({push: mockPush})}}))
jest.mock("@/stores/miniappLaunch", () => ({setMiniappOpeningAnimation: jest.fn()}))
jest.mock("@/utils/PermissionsUtils", () => ({
  checkPermissionsUI: (...args: unknown[]) => mockPermissions(...args),
  askPermissionsUI: (...args: unknown[]) => mockAskPermissions(...args),
}))
jest.mock("@/contexts/ModalContext", () => ({showAlert: (...args: unknown[]) => mockAlert(...args)}))
jest.mock("@/components/miniapp/offlineHostedPackages", () => ({isOfflineHosted: () => false}))
jest.mock("@/constants/miniapps", () => ({SYSTEM_APPS: ["com.mentra.settings", "com.mentra.ai"]}))
jest.mock("@/utils/uninstallAppUI", () => ({uninstallAppUI: jest.fn()}))
jest.mock("@/utils/storage", () => ({storage: {load: () => ({is_ok: () => false}), save: jest.fn()}}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@/components/home/AppIcon", () => () => null)
jest.mock("@/components/home/DraggableList", () => ({DraggableList: () => null}))
jest.mock("@/components/ui/GlassView", () => require("react-native").View)
jest.mock("expo-blur", () => ({BlurView: require("react-native").View}))
jest.mock("@/components/ignite", () => ({
  Icon: () => null,
  Text: ({text}: {text: string}) => {
    const {Text} = require("react-native")
    return <Text>{text}</Text>
  },
}))
jest.mock("react-native-draggable-masonry", () => ({
  DraggableMasonryList: ({
    data,
    renderItem,
    onDragStart,
    onDragEnd,
    sortEnabled,
  }: {
    onDragStart: (event: {key: string; fromIndex: number}) => void
    onDragEnd: (event: {data: ClientApp[]}) => void
    sortEnabled: boolean
    data: ClientApp[]
    renderItem: (input: {item: ClientApp}) => React.ReactNode
  }) => {
    const {View} = require("react-native")
    return (
      <View testID={sortEnabled ? "grid.home" : "grid.drawer"} onDragStart={onDragStart} onDragEnd={onDragEnd}>
        {data.map((item) => (
          <View key={item.packageName}>{renderItem({item})}</View>
        ))}
      </View>
    )
  },
}))

// Native geometry is irrelevant here; leaving the ref unset uses the menu's
// existing fallback position while preserving the actual long-press handler.
jest.mock("react-native/Libraries/Components/Pressable/Pressable", () => {
  const {View} = require("react-native")
  return {
    __esModule: true,
    default: function MockPressable({ref: _ref, ...props}: Record<string, unknown>) {
      return <View {...props} />
    },
  }
})

function app(index: number, hidden = false): ClientApp {
  const name = `App ${String(index).padStart(2, "0")}`
  return {packageName: `app.${index}`, name, hidden} as ClientApp
}

beforeEach(() => {
  jest.clearAllMocks()
  mockOrder = {}
  mockManaged = new Set()
  mockApps = [app(0), app(1, true)]
})

const homeOrder = () =>
  screen.getAllByTestId(/^home\.miniapp\./).map((node) => String(node.props.testID).replace("home.miniapp.", ""))

test("Home shows the six miniapps it picked, however many the phone has", () => {
  mockApps = Array.from({length: 23}, (_, index) => app(index))
  render(<AppsGrid />)
  expect(homeOrder()).toEqual(["app.0", "app.1", "app.2", "app.3", "app.4", "app.5"])
})

test("Home's last tile is More, which asks for every miniapp", () => {
  const onMore = jest.fn()
  render(<AppsGrid onMore={onMore} />)
  const tiles = screen.getAllByTestId(/^home\.(miniapp\.|apps\.more$)/).map((node) => node.props.testID)
  expect(tiles.at(-1)).toBe("home.apps.more")
  fireEvent.press(screen.getByTestId("home.apps.more"))
  expect(onMore).toHaveBeenCalledTimes(1)
})

test("Home has no tile for a hidden miniapp", () => {
  render(<AppsGrid />)
  expect(homeOrder()).toEqual(["app.0"])
})

const menuLabels = () =>
  ["appInfo:start", "appInfo:stop", "appInfo:settings", "appInfo:addToHome", "appInfo:uninstall"].filter((label) =>
    screen.queryByText(label),
  )

test("holding a tile opens its menu: Open, Info and Remove", () => {
  mockManaged = new Set(["app.1"])
  render(<AppsGrid />)
  expect(menuLabels()).toEqual([])
  fireEvent(screen.getByTestId("home.miniapp.app.0"), "longPress")
  expect(menuLabels()).toEqual(["appInfo:start", "appInfo:settings", "appInfo:uninstall"])
})

test("a managed miniapp's menu has no Remove", () => {
  mockManaged = new Set(["app.0"])
  render(<AppsGrid />)
  fireEvent(screen.getByTestId("home.miniapp.app.0"), "longPress")
  expect(menuLabels()).toEqual(["appInfo:start", "appInfo:settings"])
})

test("a running miniapp's menu offers Stop in place of Open", () => {
  mockApps = [{...app(0), running: true} as ClientApp]
  render(<AppsGrid />)
  fireEvent(screen.getByTestId("home.miniapp.app.0"), "longPress")
  expect(menuLabels()).toEqual(["appInfo:stop", "appInfo:settings", "appInfo:uninstall"])
})

test("a first-party miniapp's dev copy offers Uninstall; its release doesn't", () => {
  mockApps = [
    {packageName: "com.mentra.ai", name: "Mentra AI"} as ClientApp,
    {packageName: "com.mentra.ai@dev", name: "Mentra AI"} as ClientApp,
  ]
  render(<AppsGrid />)
  fireEvent(screen.getByTestId("home.miniapp.com.mentra.ai@dev"), "longPress")
  expect(menuLabels()).toEqual(["appInfo:start", "appInfo:settings", "appInfo:uninstall"])
  fireEvent.press(screen.getByText("appInfo:uninstall"))
  expect(jest.requireMock("@/utils/uninstallAppUI").uninstallAppUI).toHaveBeenCalledWith(
    expect.objectContaining({packageName: "com.mentra.ai@dev"}),
  )
})

test("a first-party miniapp's release offers no Uninstall", () => {
  mockApps = [{packageName: "com.mentra.ai", name: "Mentra AI"} as ClientApp]
  render(<AppsGrid />)
  fireEvent(screen.getByTestId("home.miniapp.com.mentra.ai"), "longPress")
  expect(menuLabels()).toEqual(["appInfo:start"])
})

test("uninstallableFromHome keeps first-party releases and frees every dev or local copy", () => {
  expect(uninstallableFromHome("com.mentra.ai")).toBe(false)
  expect(uninstallableFromHome("com.mentra.ai@dev")).toBe(true)
  expect(uninstallableFromHome("com.mentra.ai@local")).toBe(true)
  expect(uninstallableFromHome("com.acme.notes")).toBe(true)
})
