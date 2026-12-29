import {act, fireEvent, render} from "@testing-library/react-native"

import {UnwornPowerOffTimeoutSetting} from "./UnwornPowerOffTimeoutSetting"

let mockSettingsListener: (event: unknown) => void
const mockGetWearSettings = jest.fn()
const mockSetTimeout = jest.fn()
jest.mock("@mentra/bluetooth-sdk", () => ({
  __esModule: true,
  default: {
    addListener: (name: string, callback: (event: unknown) => void) => {
      if (name === "wear_settings") mockSettingsListener = callback
      return {remove: jest.fn()}
    },
    getWearSettings: () => mockGetWearSettings(),
    setUnwornPowerOffTimeout: (ms: number) => mockSetTimeout(ms),
  },
}))
// The English of en.ts, with its {{count}} plurals, so the assertions read as the screen does.
jest.mock("@/i18n", () => ({
  translate: (key: string, options: Record<string, string | number> = {}) => {
    const [section, name] = key.split(":")
    const strings = require("@/i18n/en").default[section] as Record<string, string>
    const count = options.count
    const text = (count !== undefined && strings[`${name}_${count === 1 ? "one" : "other"}`]) || strings[name] || key
    return text.replace(/\{\{(\w+)\}\}/g, (_: string, word: string) => String(options[word]))
  },
}))
jest.mock("@/contexts/ThemeContext", () => ({useAppTheme: () => ({theme: {colors: {textDim: "grey", tint: "red"}}})}))
jest.mock("@/components/ignite", () => ({
  Text: (props: {text: string; testID?: string}) => {
    const {Text} = require("react-native")
    return <Text testID={props.testID}>{props.text}</Text>
  },
}))
// The picker as a button per option, labelled with its value, and its description.
jest.mock("@/components/settings/SelectSetting", () => ({
  __esModule: true,
  default: (props: {
    value: string
    description: string
    options: {value: string}[]
    onValueChange: (v: string) => void
  }) => {
    const {Pressable, Text, View} = require("react-native")
    return (
      <View>
        <Text testID="select.value">{props.value}</Text>
        <Text testID="select.description">{props.description}</Text>
        {props.options.map((o) => (
          <Pressable key={o.value} testID={`select.${o.value}`} onPress={() => props.onValueChange(o.value)} />
        ))}
      </View>
    )
  },
}))

const supported = {
  wearDetectionEnabled: true,
  unwornPowerOffEnabled: true,
  unwornPowerOffTimeoutMs: 1_200_000,
  supported: {wearSensor: true, unwornPowerOffTimeout: true},
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSetTimeout.mockImplementation(async (ms: number) => ms)
})

it("shows the glasses' value in minutes and sends nothing on mount", async () => {
  mockGetWearSettings.mockResolvedValue(supported)
  const tree = render(<UnwornPowerOffTimeoutSetting />)
  await act(async () => {})
  expect(tree.getByTestId("select.value").props.children).toBe("1200000")
  expect(tree.getByTestId("glasses.unwornPowerOffTimeout.reported").props.children).toBe(
    "The glasses report 20 minutes.",
  )
  expect(tree.getByTestId("glasses.unwornPowerOffTimeout.enabled")).toBeTruthy()
  expect(mockSetTimeout).not.toHaveBeenCalled()
  tree.unmount()
})

it("sends the person's choice in milliseconds, once", async () => {
  mockGetWearSettings.mockResolvedValue(supported)
  const tree = render(<UnwornPowerOffTimeoutSetting />)
  await act(async () => {})
  await act(async () => {
    fireEvent.press(tree.getByTestId("select.300000"))
  })
  expect(mockSetTimeout).toHaveBeenCalledTimes(1)
  expect(mockSetTimeout).toHaveBeenCalledWith(300_000)
  // Choosing the value the glasses already have sends nothing.
  await act(async () => {
    fireEvent.press(tree.getByTestId("select.1200000"))
  })
  expect(mockSetTimeout).toHaveBeenCalledTimes(1)
  tree.unmount()
})

it("keeps a value off the minute as the glasses report it", async () => {
  mockGetWearSettings.mockResolvedValue({...supported, unwornPowerOffTimeoutMs: 90_000})
  const tree = render(<UnwornPowerOffTimeoutSetting />)
  await act(async () => {})
  expect(tree.getByTestId("select.value").props.children).toBe("90000")
  expect(tree.getByTestId("glasses.unwornPowerOffTimeout.reported").props.children).toBe(
    "The glasses report 90 seconds.",
  )
  // Choosing the value shown sends nothing: it is the glasses' own.
  await act(async () => {
    fireEvent.press(tree.getByTestId("select.90000"))
  })
  expect(mockSetTimeout).not.toHaveBeenCalled()
  tree.unmount()
})

it("is greyed out with a firmware note when the glasses can't take a timeout", async () => {
  mockGetWearSettings.mockResolvedValue({
    ...supported,
    unwornPowerOffTimeoutMs: null,
    supported: {wearSensor: true, unwornPowerOffTimeout: false},
  })
  const tree = render(<UnwornPowerOffTimeoutSetting />)
  await act(async () => {})
  expect(tree.getByTestId("glasses.unwornPowerOffTimeout.disabled").props.pointerEvents).toBe("none")
  expect(tree.getByTestId("select.description").props.children).toBe("Needs newer glasses firmware")
  tree.unmount()
})

it("follows wear_settings and explains a refused value", async () => {
  mockGetWearSettings.mockResolvedValue(supported)
  mockSetTimeout.mockRejectedValueOnce(new Error("out_of_range"))
  const tree = render(<UnwornPowerOffTimeoutSetting />)
  await act(async () => {})
  await act(async () => {
    mockSettingsListener({...supported, unwornPowerOffTimeoutMs: 3_600_000})
  })
  expect(tree.getByTestId("select.value").props.children).toBe("3600000")
  await act(async () => {
    fireEvent.press(tree.getByTestId("select.60000"))
  })
  expect(tree.getByTestId("glasses.unwornPowerOffTimeout.reported").props.children).toBe(
    "The glasses refused that value (1 minute to 24 hours).",
  )
  expect(tree.getByTestId("select.value").props.children).toBe("3600000")
  tree.unmount()
})
