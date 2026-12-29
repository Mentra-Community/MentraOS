import {act, fireEvent, render} from "@testing-library/react-native"

import WorkspaceConfirmScreen from "@/app/auth/workspace-confirm"

type RemovedEvent = {data: {action: {type: string}}}
type PreventRemoveCallback = (options: RemovedEvent & {repeat: () => void}) => void
const mockRemovedListeners = new Set<(event: RemovedEvent) => void>()
const mockNavigation = {
  addListener: jest.fn((name: string, listener: (event: RemovedEvent) => void) => {
    if (name !== "removed") return () => {}
    mockRemovedListeners.add(listener)
    return () => mockRemovedListeners.delete(listener)
  }),
}
/** The latest usePreventRemove registration, as expo-router's navigator sees it. */
const mockPreventRemove: {prevent: boolean; callback?: PreventRemoveCallback} = {prevent: false}
/**
 * Dispatch a removal as expo-router does: while removal is prevented the action is held and
 * handed to the callback, which lets it through with `repeat`; a removal that goes through
 * emits "removed". Returns whether the screen was removed.
 */
const mockRemove = (type: string) => {
  const data = {action: {type}}
  if (mockPreventRemove.prevent) {
    let repeated = false
    mockPreventRemove.callback?.({data, repeat: () => (repeated = true)})
    if (!repeated) return false
  }
  for (const listener of [...mockRemovedListeners]) listener({data})
  return true
}
const mockNavigationState = {
  goBack: jest.fn(),
  replace: jest.fn(),
  incPreventBack: jest.fn(),
  decPreventBack: jest.fn(),
  setAndroidBackFn: jest.fn(),
}
const mockCandidate = {
  workspaceOrigin: "https://workspace.example",
  manifest: {displayName: "Example", auth: {mode: "microsoft-entra"}},
}
const mockDeployment = {
  candidate: mockCandidate,
  clearCandidate: jest.fn(),
  store: {activate: jest.fn()},
}
const mockLogout = jest.fn()
const mockShowAlert = jest.fn()

jest.mock("@/utils/AlertUtils", () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockShowAlert(...args),
}))
jest.mock("expo-router", () => ({
  useNavigation: () => mockNavigation,
  useFocusEffect: (effect: () => void) => require("react").useEffect(effect, [effect]),
  usePreventRemove: (prevent: boolean, callback?: PreventRemoveCallback) => {
    mockPreventRemove.prevent = prevent
    mockPreventRemove.callback = callback
    return () => {}
  },
}))
jest.mock("@/stores/navigation", () => ({
  useNavigationStore: Object.assign(
    (selector: (state: typeof mockNavigationState) => unknown) => selector(mockNavigationState),
    {getState: () => mockNavigationState},
  ),
}))
jest.mock("@/services/deployment", () => ({
  useDeployment: () => mockDeployment,
  microsoftSource: () => ({mode: "microsoft-entra"}),
}))
jest.mock("@/utils/LogoutUtils", () => ({
  LogoutUtils: {performCompleteLogout: (...args: unknown[]) => mockLogout(...args)},
}))
jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: {colors: {background: "white"}}}),
}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@/components/auth/WorkspaceBrand", () => ({WorkspaceBrand: () => null}))
jest.mock("@/components/ignite", () => {
  const {Text, View, Pressable} = require("react-native")
  return {
    Text,
    Screen: View,
    Header: () => null,
    Button: ({text, onPress, disabled}: {text: string; onPress: () => void; disabled: boolean}) => (
      <Pressable onPress={onPress} disabled={disabled}>
        <Text>{text}</Text>
      </Pressable>
    ),
  }
})

beforeEach(() => {
  jest.clearAllMocks()
  mockRemovedListeners.clear()
  mockPreventRemove.prevent = false
  mockPreventRemove.callback = undefined
  mockLogout.mockResolvedValue(undefined)
  mockDeployment.store.activate.mockReset().mockResolvedValue(undefined)
})

it("stays on confirmation after a persistence failure and allows retry", async () => {
  mockDeployment.store.activate.mockRejectedValueOnce(new Error("Cannot persist settings"))
  const screen = render(<WorkspaceConfirmScreen />)
  await act(async () => fireEvent.press(screen.getByText("common:continue")))
  expect(mockShowAlert).toHaveBeenCalledWith("common:error", "Cannot persist settings", [{text: "common:ok"}])
  expect(mockNavigationState.replace).not.toHaveBeenCalled()
  expect(mockDeployment.clearCandidate).not.toHaveBeenCalled()

  await act(async () => fireEvent.press(screen.getByText("common:continue")))
  expect(mockDeployment.store.activate).toHaveBeenCalledTimes(2)
  expect(mockNavigationState.replace).toHaveBeenCalledWith("/auth/workspace-signin")
})

it.each(["immediate", "deferred"])("does not cancel the %s iOS replacement after confirmation", async (timing) => {
  let replaced: boolean | undefined
  mockNavigationState.replace.mockImplementation(() => {
    if (timing === "immediate") replaced = mockRemove("REPLACE")
  })
  const screen = render(<WorkspaceConfirmScreen />)
  await act(async () => fireEvent.press(screen.getByText("common:continue")))
  if (timing === "deferred") {
    act(() => {
      replaced = mockRemove("REPLACE")
    })
  }

  expect(mockLogout).toHaveBeenCalledWith({skipAuthSignOut: true})
  expect(mockDeployment.store.activate).toHaveBeenCalledWith(mockCandidate)
  expect(mockNavigationState.replace).toHaveBeenCalledWith("/auth/workspace-signin")
  expect(replaced).toBe(true)
  expect(mockNavigationState.goBack).not.toHaveBeenCalled()
})

it("blocks back during teardown and allows back before activation", async () => {
  let finishLogout!: () => void
  mockLogout.mockImplementation(() => new Promise<void>((resolve) => (finishLogout = resolve)))
  const screen = render(<WorkspaceConfirmScreen />)
  act(() => {
    mockRemove("GO_BACK")
  })
  expect(mockNavigationState.goBack).toHaveBeenCalledTimes(1)
  mockNavigationState.goBack.mockClear()

  fireEvent.press(screen.getByText("common:continue"))
  let removed!: boolean
  act(() => {
    removed = mockRemove("GO_BACK")
  })
  expect(removed).toBe(false)
  expect(mockNavigationState.goBack).not.toHaveBeenCalled()
  expect(mockDeployment.store.activate).not.toHaveBeenCalled()
  await act(async () => finishLogout())
})
