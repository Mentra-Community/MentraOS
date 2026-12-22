import {Stack} from "expo-router"
// Plain screens for the router, not app UI: the Ignite Text needs the theme and i18n providers.
// eslint-disable-next-line no-restricted-imports
import {Text} from "react-native"
import {act, renderRouter, screen} from "expo-router/testing-library"
import * as Linking from "expo-linking"
import {engine} from "@mentra/engine"
import {result as Res} from "typesafe-ts"

import {redirectSystemPath} from "@/app/+native-intent"
import InitScreen from "@/app/index"
import {DeeplinkProvider, useDeeplink} from "@/contexts/DeeplinkContext"
import {createConsumerDeployment} from "@/services/deployment/officialManifest"
import {deploymentStore} from "@/services/deployment/store"
import {fetchMinimumClientVersion} from "@/utils/cloudVersion"

// A link the app doesn't know, through the real link handling, navigation store, router and boot screen: whoever is
// signed in ends on Home with their deployment, and only a signed-out person sees sign-in.

const mockDeployment = createConsumerDeployment()
let mockSignedIn = true

jest.mock("expo-application", () => ({applicationId: "com.mentra.mentra"}))
jest.mock("@/contexts/AuthContext", () => ({
  useAuth: () =>
    mockSignedIn
      ? {user: {id: "person"}, session: {token: "token"}, loading: false}
      : {user: null, session: null, loading: false},
}))
jest.mock("@/utils/auth/authClient", () => ({
  __esModule: true,
  default: {
    getSession: async () => ({is_error: () => false, value: mockSignedIn ? {token: "token"} : {}}),
  },
}))
jest.mock("@/utils/auth/confirmLinkSignIn", () => ({confirmLinkSignIn: jest.fn()}))
jest.mock("@/services/attendedPermissionRequest", () => ({requestAttendedPermissions: jest.fn()}))
jest.mock("@/services/permissionStatusRequest", () => ({publishPermissionStatusRequest: jest.fn()}))
jest.mock("@/services/miniapps/loadAuthoringMiniapp", () => ({loadAuthoringMiniapp: jest.fn()}))
jest.mock("@/services/miniapps/miniappInstallFlow", () => ({startMiniappInstallFromLink: jest.fn()}))
jest.mock("@/components/diagnostics/IncidentReportRequest", () => ({__esModule: true, default: () => null}))
jest.mock("@/contexts/SplashLoaderProvider", () => ({useSplashLoader: () => ({setSplashEnabled: jest.fn()})}))
jest.mock("@/contexts/ThemeContext", () => ({useAppTheme: () => ({theme: {colors: {}}})}))
jest.mock("@/services/deployment", () => ({
  ...jest.requireActual("@/services/deployment/store"),
  ...jest.requireActual("@/services/deployment/refresh"),
  useDeployment: () => ({activeDeployment: mockDeployment, selectionResolved: true}),
}))
jest.mock("@/utils/confirmCloudSwitch", () => ({confirmCloudSwitch: jest.fn()}))
jest.mock("@/utils/LogoutUtils", () => ({LogoutUtils: {performCompleteLogout: jest.fn()}}))
jest.mock("@/stores/capsule", () => ({useCapsuleStore: {getState: () => ({active: null})}}))
jest.mock("@/services/MantleManager", () => ({
  __esModule: true,
  default: {init: async () => {}, isInitialized: () => true, applyDeploymentUpdate: jest.fn()},
}))
jest.mock("@/utils/cloudVersion", () => ({fetchMinimumClientVersion: jest.fn()}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@/components/brands/MentraLogoStandalone", () => ({MentraLogoStandalone: () => null}))
jest.mock("@/components/splash/SplashVideo", () => ({SplashVideo: () => null}))
jest.mock("@/components/ignite", () => {
  const {View} = require("react-native")
  return {Screen: View, Header: () => null, Icon: () => null, Text: () => null, Button: () => null}
})

// Every listener for links, as iOS has them: the router's and DeeplinkProvider's. Each reads its own copy of
// expo-linking's mock: the router's is made from the mock itself, the app's is this file's.
const linkListeners = new Set<(event: {url: string}) => void>()
let mockInitialUrl: string | null = null
for (const linking of [Linking, jest.requireMock("expo-linking")]) {
  Object.assign(linking, {
    addEventListener: (_type: "url", listener: (event: {url: string}) => void) => {
      linkListeners.add(listener)
      return {remove: () => linkListeners.delete(listener)}
    },
    getInitialURL: async () => mockInitialUrl,
  })
}

let processUrl: ReturnType<typeof useDeeplink>["processUrl"]
function Probe() {
  processUrl = useDeeplink().processUrl
  return null
}

const routes = {
  "_layout": () => (
    <DeeplinkProvider>
      <Probe />
      <Stack screenOptions={{headerShown: false}} />
    </DeeplinkProvider>
  ),
  "index": InitScreen,
  "home": () => <Text>home</Text>,
  "auth/start": () => <Text>sign in</Text>,
  "auth/company-signin": () => <Text>signing in with Microsoft</Text>,
  "+native-intent": {redirectSystemPath},
}

const originalVersion = process.env.EXPO_PUBLIC_MENTRAOS_VERSION
afterAll(() => {
  if (originalVersion === undefined) delete process.env.EXPO_PUBLIC_MENTRAOS_VERSION
  else process.env.EXPO_PUBLIC_MENTRAOS_VERSION = originalVersion
})

beforeEach(async () => {
  process.env.EXPO_PUBLIC_MENTRAOS_VERSION = "3.0.0"
  await deploymentStore.returnToMentra()
  await engine.settings.setManyLocal({onboarding_completed: true, default_wearable: "Simulated Glasses"})
  jest.mocked(fetchMinimumClientVersion).mockResolvedValue(Res.ok({required: "1.0.0", recommended: "1.0.0"}))
})

const open = async (url: string) => {
  await act(async () => {
    await processUrl(url)
  })
  // The link's own delay, then the boot screen's. renderRouter runs on fake timers.
  for (let i = 0; i < 10; i++) await act(() => jest.advanceTimersByTimeAsync(500))
}

it.each(["com.mentra://no-such-screen", "com.mentra://auth/start"])(
  "ends %s on Home for a signed-in person, with their deployment still saved",
  async (url) => {
    mockSignedIn = true
    const router = await renderRouter(routes, {initialUrl: "/home"})
    await open(url)
    expect(router.getPathname()).toBe("/home")
    expect(screen.queryByText("sign in")).toBeNull()
    expect(deploymentStore.isResolved()).toBe(true)
  },
)

it("ends an unknown link on sign-in for a signed-out person", async () => {
  mockSignedIn = false
  const router = await renderRouter(routes, {initialUrl: "/home"})
  await open("com.mentra://no-such-screen")
  expect(router.getPathname()).toBe("/auth/start")
})

describe("Microsoft's answer to a sign-in, as Authenticator opens it on iOS", () => {
  const answer = "msauth.com.mentra.mentra://auth?code=made-up"

  /** Delivers a link as iOS does to a running app. */
  const receive = async (url: string) => {
    expect(linkListeners.size).toBe(2)
    await act(async () => {
      for (const listener of linkListeners) listener({url})
    })
    for (let i = 0; i < 10; i++) await act(() => jest.advanceTimersByTimeAsync(500))
  }

  beforeEach(() => {
    mockSignedIn = false
  })
  afterEach(() => {
    mockInitialUrl = null
  })

  it("leaves the person on the screen their sign-in started from", async () => {
    const router = await renderRouter(routes, {initialUrl: "/auth/company-signin"})
    await receive(answer)
    expect(router.getPathname()).toBe("/auth/company-signin")
    expect(screen.getByText("signing in with Microsoft")).toBeTruthy()
  })

  it("starts the app as usual when iOS had closed it meanwhile", async () => {
    mockInitialUrl = answer
    const router = await renderRouter(routes, {initialUrl: answer})
    for (let i = 0; i < 10; i++) await act(() => jest.advanceTimersByTimeAsync(500))
    expect(router.getPathname()).toBe("/auth/start")
  })

  it("is only this app's: another app's answer is an unknown link", async () => {
    const router = await renderRouter(routes, {initialUrl: "/auth/company-signin"})
    await receive("msauth.com.mentra.mentra.dev://auth?code=made-up")
    expect(router.getPathname()).toBe("/auth/start")
  })
})
