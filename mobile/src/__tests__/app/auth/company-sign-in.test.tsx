import {act, fireEvent, render} from "@testing-library/react-native"
import type {ReactNode} from "react"

import CompanyNotConnectedScreen from "@/app/auth/company-not-connected"
import CompanyRefusedScreen from "@/app/auth/company-refused"
import WorkspaceScreen from "@/app/auth/workspace"
import {CompanySignInRefusedError} from "@/services/deployment/companySignInRefusal"

const mockPush = jest.fn()
const mockReplaceAll = jest.fn()
const mockSignInWithCompany = jest.fn()
const mockDiscover = jest.fn()
const mockResolveCandidate = jest.fn()
const mockShowAlert = jest.fn()
const mockOpenURL = jest.fn()
let mockParams: Record<string, string> = {}

jest.mock("expo-router", () => ({useLocalSearchParams: () => mockParams}))
jest.mock("@/stores/navigation", () => ({
  useNavigationStore: {
    getState: () => ({push: mockPush, replaceAll: mockReplaceAll, replace: jest.fn(), goBack: jest.fn()}),
  },
}))
jest.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({signInWithCompany: (...args: unknown[]) => mockSignInWithCompany(...args)}),
}))
jest.mock("@/services/cloudClient", () => ({resolvedEndpoints: () => ({core: "https://core.example"})}))
jest.mock("@/services/deployment", () => {
  const discovery = jest.requireActual("@/services/deployment/companyDiscovery")
  const refusal = jest.requireActual("@/services/deployment/companySignInRefusal")
  return {
    ...discovery,
    ...refusal,
    DeploymentResolutionError: class extends Error {},
    discoverCompany: (...args: unknown[]) => mockDiscover(...args),
    resolveDeploymentCandidate: (...args: unknown[]) => mockResolveCandidate(...args),
    useDeployment: () => ({setCandidate: jest.fn(), clearCandidate: jest.fn()}),
  }
})
jest.mock("@/components/auth/WorkspaceBrand", () => ({WorkspaceBrand: () => null}))
jest.mock("@/utils/AlertUtils", () => ({__esModule: true, default: (...args: unknown[]) => mockShowAlert(...args)}))
jest.mock("@/i18n", () => ({
  translate: (key: string, options?: Record<string, string>) =>
    options ? `${key} ${Object.values(options).join(" ")}` : key,
}))
jest.mock("@/contexts/ThemeContext", () => ({useAppTheme: () => ({theme: {colors: {textDim: "gray"}}})}))
jest.mock("@/components/ignite", () => {
  const {Pressable, Text} = require("react-native")
  return {
    Button: ({text, onPress, disabled}: {text: string; onPress: () => void; disabled?: boolean}) => (
      <Pressable onPress={onPress} disabled={disabled}>
        <Text>{text}</Text>
      </Pressable>
    ),
    Header: () => null,
    Icon: () => null,
    Screen: ({children}: {children: ReactNode}) => children,
    Text: ({text, children}: {text?: string; children?: ReactNode}) => <Text>{text ?? children}</Text>,
  }
})

beforeEach(() => {
  jest.clearAllMocks()
  mockParams = {}
  jest.spyOn(console, "warn").mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

async function submit(address: string) {
  const screen = render(<WorkspaceScreen />)
  fireEvent.changeText(screen.getByTestId("company-sign-in-address"), address)
  await act(async () => fireEvent.press(screen.getByText("common:continue")))
  return screen
}

test("a connected company's work email opens its Microsoft sign-in and lands on home", async () => {
  mockDiscover.mockResolvedValue({
    result: "connected",
    domain: "company.example",
    organizationName: "Company",
    signIn: "microsoft",
  })
  mockSignInWithCompany.mockResolvedValue(undefined)
  await submit("Person@Company.example")
  expect(mockDiscover).toHaveBeenCalledWith("person@company.example", {coreUrl: "https://core.example"})
  expect(mockSignInWithCompany).toHaveBeenCalledWith({email: "person@company.example", domain: "company.example"})
  expect(mockReplaceAll).toHaveBeenCalledWith("/")
})

test("closing Microsoft's page leaves the person on the screen, without an error", async () => {
  mockDiscover.mockResolvedValue({result: "connected", domain: "c.example", organizationName: "C", signIn: "microsoft"})
  mockSignInWithCompany.mockRejectedValue(Object.assign(new Error("cancelled"), {code: "ENTRA_CANCELLED"}))
  await submit("person@c.example")
  expect(mockReplaceAll).not.toHaveBeenCalled()
  expect(mockShowAlert).not.toHaveBeenCalled()
})

test("a failed Microsoft sign-in says so", async () => {
  mockDiscover.mockResolvedValue({result: "connected", domain: "c.example", organizationName: "C", signIn: "microsoft"})
  mockSignInWithCompany.mockRejectedValue(new Error("organization_not_connected"))
  await submit("person@c.example")
  expect(mockShowAlert).toHaveBeenCalledWith(
    "workspace:signInFailedTitle",
    "workspace:signInFailedDescription",
    expect.any(Array),
  )
})

test("Core refusing the first exchange for a directory that isn't connected goes to the IT screen", async () => {
  mockDiscover.mockResolvedValue({result: "connected", domain: "c.example", organizationName: "C", signIn: "microsoft"})
  mockSignInWithCompany.mockRejectedValue(new CompanySignInRefusedError("not_connected"))
  await submit("person@c.example")
  // Pushed over this screen, so Back returns to the company sign-in rather than the start screen.
  expect(mockPush).toHaveBeenCalledWith("/auth/company-not-connected", {email: "person@c.example", domain: "c.example"})
  expect(mockReplaceAll).not.toHaveBeenCalled()
  expect(mockShowAlert).not.toHaveBeenCalled()
})

test.each(["not_allowed", "refused"] as const)("a %s refusal goes to the refusal screen", async (refusal) => {
  mockDiscover.mockResolvedValue({result: "connected", domain: "c.example", organizationName: "C", signIn: "microsoft"})
  mockSignInWithCompany.mockRejectedValue(new CompanySignInRefusedError(refusal))
  await submit("person@c.example")
  expect(mockPush).toHaveBeenCalledWith("/auth/company-refused", {email: "person@c.example", refusal})
  expect(mockReplaceAll).not.toHaveBeenCalled()
  expect(mockShowAlert).not.toHaveBeenCalled()
})

test("the refusal screen says why and goes back to try another account", () => {
  mockParams = {email: "person@c.example", refusal: "not_allowed"}
  const screen = render(<CompanyRefusedScreen />)
  expect(screen.getByText("workspace:notAllowedTitle")).toBeTruthy()
  expect(screen.getByText("workspace:notAllowedDescription person@c.example")).toBeTruthy()
  fireEvent.press(screen.getByText("workspace:useMentraAccount"))
  expect(mockReplaceAll).toHaveBeenCalledWith("/auth/start")
})

test("Core's other refusals read as Mentra not signing the person in", () => {
  mockParams = {email: "person@c.example", refusal: "refused"}
  const screen = render(<CompanyRefusedScreen />)
  expect(screen.getByText("workspace:refusedTitle")).toBeTruthy()
  expect(screen.getByText("workspace:refusedDescription person@c.example")).toBeTruthy()
})

test("a directory that hasn't connected goes to the IT screen", async () => {
  mockDiscover.mockResolvedValue({
    result: "not_connected",
    domain: "c.example",
    connectUrl: "https://portal.example/connect",
    connectStartUrl: "https://portal.example/start?email=person%40c.example",
  })
  await submit("person@c.example")
  expect(mockPush).toHaveBeenCalledWith("/auth/company-not-connected", {
    email: "person@c.example",
    domain: "c.example",
    connectUrl: "https://portal.example/connect",
    connectStartUrl: "https://portal.example/start?email=person%40c.example",
  })
})

test("a work account that isn't found says which domain", async () => {
  mockDiscover.mockResolvedValue({result: "not_found", domain: "c.example"})
  const screen = await submit("person@c.example")
  expect(screen.getByText("workspace:workAccountNotFound c.example")).toBeTruthy()
})

test("a personal email offers the way back to sign-in without asking Core", async () => {
  const screen = await submit("someone@gmail.com")
  expect(mockDiscover).not.toHaveBeenCalled()
  expect(screen.getByText("workspace:personalEmail")).toBeTruthy()
  fireEvent.press(screen.getByText("workspace:backToSignIn"))
  expect(mockReplaceAll).toHaveBeenCalledWith("/auth/start")
})

test("an organization address resolves its Private Cloud as before", async () => {
  mockResolveCandidate.mockResolvedValue({workspaceOrigin: "https://mentra.company.example"})
  await submit("mentra.company.example")
  expect(mockDiscover).not.toHaveBeenCalled()
  expect(mockResolveCandidate).toHaveBeenCalledWith("mentra.company.example", expect.any(Object))
  expect(mockPush).toHaveBeenCalledWith("/auth/workspace-confirm")
})

test("a managed work email opens on its company's sign-in screen", async () => {
  mockParams = {managed: "person@c.example"}
  mockDiscover.mockResolvedValue({result: "connected", domain: "c.example", organizationName: "C", signIn: "microsoft"})
  render(<WorkspaceScreen />)
  await act(async () => {})
  expect(mockPush).toHaveBeenCalledWith("/auth/company-signin", {
    email: "person@c.example",
    domain: "c.example",
    organizationName: "C",
  })
  expect(mockSignInWithCompany).not.toHaveBeenCalled()
})

test("the IT screen shares the connect link, opens Microsoft's sign-in for the admin, or offers a Mentra account instead", () => {
  const {Linking, Share} = require("react-native")
  const share = jest.spyOn(Share, "share").mockResolvedValue({action: "sharedAction"})
  jest.spyOn(Linking, "openURL").mockImplementation((url: unknown) => mockOpenURL(url))
  const connectUrl = "https://portal.example/connect"
  const connectStartUrl = "https://portal.example/start?email=person%40c.example"
  mockParams = {email: "person@c.example", domain: "c.example", connectUrl, connectStartUrl}
  const screen = render(<CompanyNotConnectedScreen />)
  fireEvent.press(screen.getByText("workspace:sendToItTeam"))
  const shared = JSON.stringify(share.mock.calls)
  expect(shared).toContain("connectShareMessage")
  expect(shared).not.toContain("person")
  fireEvent.press(screen.getByText("workspace:itAdmin"))
  expect(mockOpenURL).toHaveBeenLastCalledWith(connectStartUrl)
  fireEvent.press(screen.getByText("workspace:useMentraAccount"))
  expect(mockReplaceAll).toHaveBeenCalledWith("/auth/start")
})

test("with an older Core, which gives only the connect link, the admin opens that", () => {
  const {Linking} = require("react-native")
  jest.spyOn(Linking, "openURL").mockImplementation((url: unknown) => mockOpenURL(url))
  mockParams = {email: "person@c.example", domain: "c.example", connectUrl: "https://portal.example/connect"}
  fireEvent.press(render(<CompanyNotConnectedScreen />).getByText("workspace:itAdmin"))
  expect(mockOpenURL).toHaveBeenLastCalledWith("https://portal.example/connect")
})
