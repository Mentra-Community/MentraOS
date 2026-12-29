import {act, fireEvent, render} from "@testing-library/react-native"

import {VoiceIsolationSetting} from "./VoiceIsolationSetting"

let mockMode: "voice_isolation" | "everywhere" = "voice_isolation"
let mockConnected = true
const mockSetMode = jest.fn()
const mockSetMicPickupMode = jest.fn()

jest.mock("@mentra/engine", () => ({
  SETTINGS: {
    mic_pickup_mode: {key: "mic_pickup_mode"},
  },
  engine: {
    glasses: {
      status: () => ({state: mockConnected ? "connected" : "disconnected"}),
      onStatus: () => () => {},
    },
  },
  useSetting: () => [mockMode, mockSetMode],
}))

jest.mock("@mentra/bluetooth-sdk", () => ({
  __esModule: true,
  default: {
    setMicPickupMode: (mode: string) => mockSetMicPickupMode(mode),
  },
}))

jest.mock("@/hooks/useEngineSnapshot", () => ({
  useEngineSnapshot: (read: () => unknown) => read(),
}))

jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: {colors: {textDim: "grey", tint: "red"}}}),
}))

jest.mock("@/i18n", () => ({translate: (key: string) => key}))

jest.mock("@/components/ignite", () => ({
  Text: (props: {text: string; testID?: string}) => {
    const {Text} = require("react-native")
    return <Text testID={props.testID}>{props.text}</Text>
  },
}))

jest.mock("@/components/settings/ToggleSetting", () => ({
  __esModule: true,
  default: (props: {testID: string; value: boolean; disabled?: boolean; onValueChange: (value: boolean) => void}) => {
    const {Pressable} = require("react-native")
    return (
      <Pressable
        testID={props.testID}
        disabled={props.disabled}
        onPress={() => {
          if (!props.disabled) props.onValueChange(!props.value)
        }}
      />
    )
  },
}))

beforeEach(() => {
  jest.clearAllMocks()
  mockMode = "voice_isolation"
  mockConnected = true
  mockSetMode.mockResolvedValue({is_error: () => false})
  mockSetMicPickupMode.mockImplementation(async (mode: string) => mode)
})

it("sends everywhere over BLE and persists only after glasses confirm", async () => {
  const tree = render(<VoiceIsolationSetting />)
  await act(async () => {
    fireEvent.press(tree.getByTestId("microphone.voiceIsolation.on"))
  })
  expect(mockSetMicPickupMode).toHaveBeenCalledWith("everywhere")
  expect(mockSetMode).toHaveBeenCalledWith("everywhere")
  expect(tree.queryByTestId("microphone.voiceIsolation.status")).toBeNull()
  tree.unmount()
})

it("shows firmware message and keeps saved mode when glasses return unsupported", async () => {
  mockSetMicPickupMode.mockRejectedValue(new Error("unsupported: unknown_type"))
  const tree = render(<VoiceIsolationSetting />)
  await act(async () => {
    fireEvent.press(tree.getByTestId("microphone.voiceIsolation.on"))
  })
  expect(mockSetMicPickupMode).toHaveBeenCalledWith("everywhere")
  expect(mockSetMode).not.toHaveBeenCalled()
  expect(tree.getByText("microphoneSettings:voiceIsolationNeedsFirmware")).toBeTruthy()
  tree.unmount()
})

it("disables toggle and shows connection hint while disconnected", async () => {
  mockConnected = false
  const tree = render(<VoiceIsolationSetting />)
  expect(tree.getByText("microphoneSettings:voiceIsolationNeedsConnection")).toBeTruthy()
  await act(async () => {
    fireEvent.press(tree.getByTestId("microphone.voiceIsolation.on"))
  })
  expect(mockSetMicPickupMode).not.toHaveBeenCalled()
  tree.unmount()
})
