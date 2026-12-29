import {act, fireEvent, render} from "@testing-library/react-native"
import {UnwornPowerOffSetting} from "./UnwornPowerOffSetting"

let mockEnabled = true
let mockWear = true
let mockListener: (event: unknown) => void
const mockSetEnabled = jest.fn()
const mockSetWear = jest.fn()
const mockQuery = jest.fn(async () => {})
jest.mock("@mentra/engine", () => ({
  SETTINGS: {
    wear_detection_enabled: {key: "wear_detection_enabled"},
    unworn_power_off_enabled: {key: "unworn_power_off_enabled"},
  },
  useSetting: (key: string) =>
    key === "wear_detection_enabled" ? [mockWear, mockSetWear] : [mockEnabled, mockSetEnabled],
}))
let mockWearListener: (event: unknown) => void
const mockGetWearStatus = jest.fn(async () => ({state: "unknown"}))
jest.mock("@mentra/bluetooth-sdk-internal", () => ({
  __esModule: true,
  default: {
    addListener: (name: string, callback: (event: unknown) => void) => {
      if (name === "wear_diagnostics") mockListener = callback
      if (name === "wear_state") mockWearListener = callback
      return {remove: jest.fn()}
    },
    queryWearState: () => mockQuery(),
    getWearStatus: () => mockGetWearStatus(),
  },
}))
jest.mock("@/components/glasses/settings/UnwornPowerOffTimeoutSetting", () => ({
  UnwornPowerOffTimeoutSetting: () => null,
}))
jest.mock("@/contexts/ThemeContext", () => ({useAppTheme: () => ({theme: {colors: {textDim: "grey"}}})}))
jest.mock("@/i18n/translate", () => ({translate: (key: string) => key}))
jest.mock("@/components/ignite", () => ({
  Text: (props: {text: string; testID?: string}) => {
    const {Text} = require("react-native")
    return <Text testID={props.testID}>{props.text}</Text>
  },
}))
jest.mock("@/components/settings/ToggleSetting", () => ({
  __esModule: true,
  default: (props: {testID: string; disabled: boolean; onValueChange: (value: boolean) => void}) => {
    const {Pressable} = require("react-native")
    return <Pressable testID={props.testID} disabled={props.disabled} onPress={() => props.onValueChange(false)} />
  },
}))

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  mockEnabled = true
  mockWear = true
  mockSetEnabled.mockResolvedValue({is_error: () => false})
  mockSetWear.mockResolvedValue({is_error: () => false})
})
afterEach(() => jest.useRealTimers())

it("does not change a user preference when the controls mount", () => {
  const tree = render(<UnwornPowerOffSetting />)
  expect(mockSetEnabled).not.toHaveBeenCalled()
  expect(mockSetWear).not.toHaveBeenCalled()
  expect(mockQuery).toHaveBeenCalledTimes(1)
  tree.unmount()
})

it("does not certify a save from an uncorrelated OFF device observation", async () => {
  const tree = render(<UnwornPowerOffSetting />)
  await act(async () => {
    mockListener({worn: false, enabled: false, elapsedMs: 0, timeoutMs: 1200000})
  })
  await act(async () => {
    fireEvent.press(tree.getByTestId("glasses.unwornPowerOff.on"))
  })
  expect(mockSetEnabled).toHaveBeenCalledWith(false)
  expect(tree.queryByTestId("glasses.unwornPowerOff.confirmedOff")).toBeNull()
  await act(async () => {
    mockListener({worn: false, enabled: false, elapsedMs: 0, timeoutMs: 1200000})
  })
  expect(tree.queryByTestId("glasses.unwornPowerOff.confirmedOff")).toBeNull()
  expect(tree.getByTestId("glasses.unwornPowerOff.status")).toBeTruthy()
  expect(tree.getByText("deviceSettings:wearStatusHint")).toBeTruthy()
  tree.unmount()
})

it("does not certify OFF if saving the preference fails", async () => {
  mockSetEnabled.mockResolvedValue({is_error: () => true, error: new Error("Storage failed")})
  const tree = render(<UnwornPowerOffSetting />)
  await act(async () => {
    fireEvent.press(tree.getByTestId("glasses.unwornPowerOff.on"))
  })
  await act(async () => {
    mockListener({worn: false, enabled: false, elapsedMs: 0, timeoutMs: 1200000})
  })
  expect(tree.queryByTestId("glasses.unwornPowerOff.confirmedOff")).toBeNull()
  expect(tree.queryByText("Storage failed")).toBeNull()
  expect(tree.getByText("deviceSettings:wearSettingSaveError")).toBeTruthy()
  tree.unmount()
})

it("never labels an old OFF observation confirmed while the saved app preference is ON", async () => {
  const tree = render(<UnwornPowerOffSetting />)
  await act(async () => {
    mockListener({worn: false, enabled: false})
  })
  expect(tree.getByTestId("glasses.unwornPowerOff.on")).toBeTruthy()
  expect(tree.queryByTestId("glasses.unwornPowerOff.confirmedOff")).toBeNull()
  tree.unmount()
})

it("does not expose a raw native query error in the user-facing status", async () => {
  mockQuery.mockRejectedValueOnce(new Error("private native command error"))
  const tree = render(<UnwornPowerOffSetting />)
  mockQuery.mockRejectedValueOnce(new Error("private native command error"))
  await act(async () => {
    fireEvent.press(tree.getByTestId("glasses.unwornPowerOff.on"))
  })
  expect(tree.queryByText("private native command error")).toBeNull()
  expect(tree.getByText("deviceSettings:wearSettingSaveError")).toBeTruthy()
  tree.unmount()
})

it("keeps wear detection and the unworn power-off as two settings", async () => {
  mockEnabled = false
  const tree = render(<UnwornPowerOffSetting />)
  expect(tree.getByTestId("glasses.wearDetection.on")).toBeTruthy()
  expect(tree.getByTestId("glasses.unwornPowerOff.off")).toBeTruthy()
  await act(async () => {
    fireEvent.press(tree.getByTestId("glasses.wearDetection.on"))
  })
  expect(mockSetWear).toHaveBeenCalledWith(false)
  expect(mockSetEnabled).not.toHaveBeenCalled()
  tree.unmount()
})

it("shows whether the glasses are worn from the public wear state", async () => {
  mockGetWearStatus.mockResolvedValueOnce({state: "worn"})
  const tree = render(<UnwornPowerOffSetting />)
  await act(async () => {})
  expect(tree.getByTestId("glasses.wearState").props.children).toBe("deviceSettings:wearStateWorn")
  await act(async () => {
    mockWearListener({state: "not_worn", changedAt: 1})
  })
  expect(tree.getByTestId("glasses.wearState").props.children).toBe("deviceSettings:wearStateNotWorn")
  await act(async () => {
    mockWearListener({state: "unknown"})
  })
  expect(tree.getByTestId("glasses.wearState").props.children).toBe("deviceSettings:wearStateUnknown")
  tree.unmount()
})
