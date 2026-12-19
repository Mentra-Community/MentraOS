import {act, fireEvent, render} from "@testing-library/react-native"
import type {ReactNode} from "react"

import LoginScreen from "@/app/auth/start"
import EmailLoginScreen from "@/app/auth/email-login"
import ForgotPasswordScreen from "@/app/auth/forgot-password"

const mockPush = jest.fn()
const mockReturnToMentra = jest.fn()
const mockBeginWorkspaceSelection = jest.fn()
let mockManagedConfiguration: Record<string, unknown> = {}
const mockShowAlert = jest.fn()
const mockRouteParams: {email?: string} = {}

jest.mock("expo-router", () => ({useLocalSearchParams: () => mockRouteParams}))
jest.mock("@/contexts/NavigationHistoryContext", () => ({focusEffectPreventBack: jest.fn()}))
jest.mock("@/stores/navigation", () => ({
  useNavigationStore: {
    getState: () => ({push: mockPush, setAnimation: jest.fn(), goBack: jest.fn(), replace: jest.fn()}),
  },
}))
jest.mock("@/services/deployment", () => ({
  useDeployment: () => ({
    store: {returnToMentra: mockReturnToMentra, beginWorkspaceSelection: mockBeginWorkspaceSelection},
  }),
  readManagedSignInConfiguration: async () => mockManagedConfiguration,
  managedSignInStart: jest.requireActual("@/services/deployment/managedSignIn").managedSignInStart,
}))
jest.mock("@mentra/engine", () => ({SETTINGS: {china_deployment: {key: "china"}}, useSetting: () => [true]}))
jest.mock("@/contexts/DeeplinkContext", () => ({useDeeplink: () => ({processUrl: jest.fn()})}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: {colors: {foreground: "black", background: "white", textDim: "gray"}}}),
}))
jest.mock("@/utils/AlertUtils", () => ({__esModule: true, default: (...args: unknown[]) => mockShowAlert(...args)}))
jest.mock("@/utils/auth/authErrors", () => ({mapAuthError: (error: Error) => error.message}))
jest.mock("@/components/brands/MentraLogoStandalone", () => ({MentraLogoStandalone: () => null}))
jest.mock("assets/icons/component/AppleIcon", () => () => null, {virtual: true})
jest.mock("assets/icons/component/GoogleIcon", () => () => null, {virtual: true})
jest.mock("@/components/ignite", () => {
  const {Text} = require("react-native")
  return {
    Button: () => null,
    Header: () => null,
    Icon: () => null,
    Screen: ({children}: {children: ReactNode}) => children,
    Text: ({text, tx, children}: {text?: string; tx?: string; children?: ReactNode}) => (
      <Text>{text ?? tx ?? children}</Text>
    ),
  }
})

beforeEach(() => {
  jest.clearAllMocks()
  mockReturnToMentra.mockResolvedValue(undefined)
  delete mockRouteParams.email
})

test("Log in uses the same deployment-gated navigation for native activation and touch", async () => {
  const {getByText} = render(<LoginScreen />)
  await act(async () => fireEvent(getByText("login:logIn"), "accessibilityTap"))
  expect(mockReturnToMentra).toHaveBeenCalledTimes(1)
  expect(mockPush).toHaveBeenCalledWith("/auth/email-login")

  await act(async () => fireEvent.press(getByText("login:logIn")))
  expect(mockReturnToMentra).toHaveBeenCalledTimes(2)
  expect(mockPush).toHaveBeenCalledTimes(2)

  mockReturnToMentra.mockRejectedValue(new Error("Deployment unavailable"))
  await act(async () => fireEvent(getByText("login:logIn"), "accessibilityTap"))
  expect(mockPush).toHaveBeenCalledTimes(2)
  expect(mockShowAlert).toHaveBeenCalledWith("common:error", "Deployment unavailable", [{text: "common:ok"}])
})

test("a managed phone hides Mentra accounts and goes on to its company's sign-in, once", async () => {
  mockManagedConfiguration = {workEmail: "person@company.example", hidePersonalSignIn: true}
  try {
    const screen = render(<LoginScreen />)
    await act(async () => {})
    expect(screen.queryByText("login:logIn")).toBeNull()
    expect(mockBeginWorkspaceSelection).toHaveBeenCalledTimes(1)
    expect(mockPush).toHaveBeenCalledWith("/auth/workspace", {managed: "person@company.example"})
    screen.unmount()

    // Back on the first screen, the person chooses for themselves.
    mockPush.mockClear()
    render(<LoginScreen />)
    await act(async () => {})
    expect(mockPush).not.toHaveBeenCalled()
  } finally {
    mockManagedConfiguration = {}
  }
})

test("Forgot password opens the existing form through native activation and touch", () => {
  const {getByText} = render(<EmailLoginScreen />)
  fireEvent(getByText("login:forgotPassword"), "accessibilityTap")
  expect(mockPush).toHaveBeenCalledWith("/auth/forgot-password", {email: ""})
  expect(mockPush).toHaveBeenCalledTimes(1)
  fireEvent.press(getByText("login:forgotPassword"))
  expect(mockPush).toHaveBeenCalledTimes(2)
})

test("a signup handoff prefills sign-in and carries the email into password recovery", () => {
  mockRouteParams.email = "returning@example.test"
  const screen = render(<EmailLoginScreen />)
  expect(screen.getByPlaceholderText("login:emailPlaceholder").props.value).toBe(mockRouteParams.email)
  fireEvent.press(screen.getByText("login:forgotPassword"))
  expect(mockPush).toHaveBeenCalledWith("/auth/forgot-password", {email: mockRouteParams.email})
})

test("password recovery prefills the email passed from sign-in", () => {
  mockRouteParams.email = "returning@example.test"
  const screen = render(<ForgotPasswordScreen />)
  expect(screen.getByPlaceholderText("login:emailPlaceholder").props.value).toBe(mockRouteParams.email)
})
