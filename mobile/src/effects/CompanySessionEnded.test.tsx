import {act, render} from "@testing-library/react-native"

import {CompanySessionEnded} from "@/effects/CompanySessionEnded"
import type {ActiveDeployment} from "@/services/deployment/types"

const {cloudClientService} = jest.requireMock("@mentra/engine-host-internal") as {
  cloudClientService: {onSignInEnded: jest.Mock}
}

const mockLogout = jest.fn(() => Promise.resolve())
jest.mock("@/contexts/AuthContext", () => ({useAuth: () => ({logout: mockLogout})}))

const mockDeployment: {active: ActiveDeployment} = {active: {kind: "consumer"} as ActiveDeployment}
const mockUnderway = {value: false}
jest.mock("@/services/deployment", () => ({
  ...jest.requireActual("@/services/deployment/companySignInRefusal"),
  companySignInUnderway: () => mockUnderway.value,
  useDeployment: () => ({activeDeployment: mockDeployment.active}),
}))

const mockDeletion: {current: Promise<boolean> | null} = {current: null}
jest.mock("@/utils/auth/companyAccountDeletion", () => ({companyDeletionUnderway: () => mockDeletion.current}))

const mockReplaceAll = jest.fn()
jest.mock("@/stores/navigation", () => ({useNavigationStore: {getState: () => ({replaceAll: mockReplaceAll})}}))
const mockCloseMiniapp = jest.fn(() => Promise.resolve())
jest.mock("@/stores/capsule", () => ({
  useCapsuleStore: {getState: () => ({active: {handleRightPress: mockCloseMiniapp}})},
}))
jest.mock("@/utils/settleFrame", () => ({settleFrame: () => Promise.resolve()}))

const company = (email: string) =>
  ({kind: "consumer", source: "embedded", companySignIn: {source: "microsoft", email}}) as unknown as ActiveDeployment

/** Renders the effect and returns what Engine would call when the sign-in ends. */
function mount() {
  let ended: ((e: {code: string | null}) => void) | null = null
  cloudClientService.onSignInEnded.mockImplementation((listener: typeof ended) => {
    ended = listener
    return () => (ended = null)
  })
  const view = render(<CompanySessionEnded />)
  return {
    view,
    end: async (code: string | null) => {
      await act(async () => {
        ended?.({code})
        await Promise.resolve()
      })
    },
    listening: () => ended !== null,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockUnderway.value = false
  mockDeletion.current = null
})

test("a company session Core won't renew signs the person out onto a screen saying their organization disconnected", async () => {
  mockDeployment.active = company("person@company.example")
  const t = mount()
  await t.end("unauthorized_client")

  expect(mockCloseMiniapp).toHaveBeenCalledWith(true)
  expect(mockReplaceAll).toHaveBeenCalledWith("/auth/session-ended", {
    reason: "not_connected",
    email: "person@company.example",
  })
  expect(mockLogout).toHaveBeenCalledTimes(1)
  // The screen first, then the teardown under it.
  expect(mockReplaceAll.mock.invocationCallOrder[0]).toBeLessThan(mockLogout.mock.invocationCallOrder[0])
})

test("Microsoft asking the person to sign in again says so", async () => {
  mockDeployment.active = company("person@company.example")
  const t = mount()
  await t.end("ENTRA_INTERACTION_REQUIRED")
  expect(mockReplaceAll).toHaveBeenCalledWith("/auth/session-ended", {
    reason: "sign_in_again",
    email: "person@company.example",
  })
})

test("a first exchange refused while signing in is left to the sign-in screens", async () => {
  mockDeployment.active = company("person@company.example")
  mockUnderway.value = true
  const t = mount()
  await t.end("unauthorized_client")
  expect(mockReplaceAll).not.toHaveBeenCalled()
  expect(mockLogout).not.toHaveBeenCalled()
})

test("a Mentra account isn't signed out by it", () => {
  mockDeployment.active = {kind: "consumer", source: "embedded"} as unknown as ActiveDeployment
  const t = mount()
  expect(t.listening()).toBe(false)
})

test("the person is signed out even if closing the open miniapp or showing the screen fails", async () => {
  mockDeployment.active = company("person@company.example")
  mockCloseMiniapp.mockImplementationOnce(() => Promise.reject(new Error("the miniapp didn't close")))
  mockReplaceAll.mockImplementationOnce(() => {
    throw new Error("no navigator yet")
  })
  const t = mount()
  await t.end("unauthorized_client")
  expect(mockLogout).toHaveBeenCalledTimes(1)
})

test("the session a deletion ends is left to the deletion, which signs the person out and says so", async () => {
  mockDeployment.active = company("person@company.example")
  mockDeletion.current = Promise.resolve(true)
  const t = mount()
  await t.end("invalid_grant")
  await act(async () => {})
  expect(mockReplaceAll).not.toHaveBeenCalled()
  expect(mockLogout).not.toHaveBeenCalled()
})

test("a session that ended while a deletion was refused or cancelled still signs the person out", async () => {
  mockDeployment.active = company("person@company.example")
  mockDeletion.current = Promise.resolve(false)
  const t = mount()
  await t.end("unauthorized_client")
  await act(async () => {})
  expect(mockReplaceAll).toHaveBeenCalledWith("/auth/session-ended", {
    reason: "not_connected",
    email: "person@company.example",
  })
  expect(mockLogout).toHaveBeenCalledTimes(1)
})
