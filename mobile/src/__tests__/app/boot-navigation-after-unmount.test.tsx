import {act, render} from "@testing-library/react-native"
import {engine} from "@mentra/engine"
import {result as Res} from "typesafe-ts"

import InitScreen from "@/app/index"
import {createConsumerDeployment} from "@/services/deployment/officialManifest"
import {deploymentStore} from "@/services/deployment/store"
import {fetchMinimumClientVersion} from "@/utils/cloudVersion"

// Boot navigates once Engine is up, after a short delay. Anything that replaces the boot screen meanwhile (an ended
// company session's explanation screen, on a cold start that renews the session) must keep its screen.

const mockDeployment = createConsumerDeployment()
const mockGoHome = jest.fn()
const mockReplace = jest.fn()
const mockReplaceAll = jest.fn()
const mockInit = jest.fn(() => Promise.resolve())

jest.mock("expo-router", () => ({useRootNavigationState: () => ({key: "root"})}))
jest.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({user: {id: "person"}, session: {token: "token"}, loading: false}),
}))
jest.mock("@/contexts/DeeplinkContext", () => ({useDeeplink: () => ({processUrl: jest.fn()})}))
jest.mock("@/contexts/ThemeContext", () => ({useAppTheme: () => ({theme: {colors: {}}})}))
jest.mock("@/services/deployment", () => ({
  ...jest.requireActual("@/services/deployment/store"),
  ...jest.requireActual("@/services/deployment/refresh"),
  useDeployment: () => ({activeDeployment: mockDeployment, selectionResolved: true}),
}))
jest.mock("@/stores/navigation", () => ({
  useNavigationStore: {
    getState: () => ({
      replace: mockReplace,
      replaceAll: mockReplaceAll,
      clearHistoryAndGoHome: mockGoHome,
      getPendingRoute: () => null,
      setPendingRoute: jest.fn(),
      setAnimation: jest.fn(),
    }),
  },
}))
jest.mock("@/stores/capsule", () => ({useCapsuleStore: {getState: () => ({active: null})}}))
jest.mock("@/services/MantleManager", () => ({
  __esModule: true,
  default: {init: () => mockInit(), isInitialized: () => false, applyDeploymentUpdate: jest.fn()},
}))
jest.mock("@/utils/cloudVersion", () => ({fetchMinimumClientVersion: jest.fn()}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@/components/brands/MentraLogoStandalone", () => ({MentraLogoStandalone: () => null}))
jest.mock("@/components/splash/SplashVideo", () => ({SplashVideo: () => null}))
jest.mock("@/components/ignite", () => {
  const {View} = require("react-native")
  return {Screen: View, Header: () => null, Icon: () => null, Text: () => null, Button: () => null}
})

const originalVersion = process.env.EXPO_PUBLIC_MENTRAOS_VERSION
afterAll(() => {
  if (originalVersion === undefined) delete process.env.EXPO_PUBLIC_MENTRAOS_VERSION
  else process.env.EXPO_PUBLIC_MENTRAOS_VERSION = originalVersion
})

beforeEach(async () => {
  jest.clearAllMocks()
  process.env.EXPO_PUBLIC_MENTRAOS_VERSION = "3.0.0"
  await deploymentStore.clearSelection()
  await deploymentStore.returnToMentra()
  await engine.settings.setManyLocal({onboarding_completed: true, default_wearable: "Simulated Glasses"})
  jest.mocked(fetchMinimumClientVersion).mockResolvedValue(Res.ok({required: "1.0.0", recommended: "1.0.0"}))
})

/** Renders boot and waits until Engine is up: navigation is then its delay away. */
async function bootUntilNavigating() {
  const screen = render(<InitScreen />)
  for (let i = 0; i < 50 && mockInit.mock.calls.length === 0; i++)
    await act(() => new Promise((r) => setTimeout(r, 10)))
  expect(mockInit).toHaveBeenCalledTimes(1)
  await act(() => new Promise((r) => setTimeout(r, 20)))
  return screen
}

it("goes Home once Engine is up", async () => {
  await bootUntilNavigating()
  await act(() => new Promise((r) => setTimeout(r, 500)))
  expect(mockGoHome).toHaveBeenCalledTimes(1)
})

it("leaves a screen that replaced boot during its delay where it is", async () => {
  const screen = await bootUntilNavigating()
  // The session ended meanwhile: /auth/session-ended replaced the boot screen, which unmounts.
  screen.unmount()
  await act(() => new Promise((r) => setTimeout(r, 500)))
  expect(mockGoHome).not.toHaveBeenCalled()
  expect(mockReplace).not.toHaveBeenCalled()
})
