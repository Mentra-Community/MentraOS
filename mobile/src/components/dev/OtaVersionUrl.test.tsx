import {engine, SETTINGS} from "@mentra/engine"
import {act, fireEvent, render} from "@testing-library/react-native"

import OtaVersionUrl, {OTA_MANIFEST_PRESETS} from "./OtaVersionUrl"
import {translate} from "@/i18n"

const mockAlert = jest.fn()
const originalFetch = global.fetch
const placeholder = "e.g., http://192.168.1.100:8000/live_version.json"

jest.mock("expo-application", () => ({applicationId: "com.mentra.mentra.dev"}))
jest.mock("@/utils/AlertUtils", () => ({__esModule: true, default: (...args: unknown[]) => mockAlert(...args)}))
jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: {colors: {textDim: "gray"}}, themed: () => ({})}),
}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@/components/ui/GlassView", () => ({__esModule: true, default: require("react-native").View}))
jest.mock("@/components/ignite", () => {
  const {Text, Pressable} = require("react-native")
  return {
    Text: ({tx, children, ...props}: {tx?: string; children?: React.ReactNode}) => (
      <Text {...props}>{tx ?? children}</Text>
    ),
    Button: ({
      text,
      tx,
      onPress,
      disabled,
      accessibilityLabel,
    }: {
      text?: string
      tx?: string
      onPress: () => void
      disabled?: boolean
      accessibilityLabel?: string
    }) => (
      <Pressable onPress={onPress} disabled={disabled} accessibilityLabel={accessibilityLabel}>
        <Text>{text ?? tx}</Text>
      </Pressable>
    ),
  }
})

beforeEach(async () => {
  jest.clearAllMocks()
  await engine.settings.setManyLocal({
    [SETTINGS.ota_manifest_override_mentra_live.key]: null,
    [SETTINGS.ota_manifest_override_mentra_live_2.key]: null,
    [SETTINGS.saved_ota_version_urls.key]: [],
  })
  jest.spyOn(global, "fetch").mockResolvedValue({ok: true, status: 200, json: async () => ({apps: {}})} as Response)
})

afterAll(() => {
  global.fetch = originalFetch
})

it("lists the April and January factory sets without any bookmarks", () => {
  const screen = render(<OtaVersionUrl />)
  expect(screen.getByText(translate("debug:otaPresetBatch3April"))).toBeTruthy()
  expect(screen.getByText(translate("debug:otaPresetDay1January"))).toBeTruthy()
  expect(screen.queryByText("My URLs")).toBeNull()
})

it.each(OTA_MANIFEST_PRESETS.map((preset) => [translate(preset.labelTx), preset.url]))(
  "fills, tests and saves %s like a bookmark, as Mentra Live's override only",
  async (label, url) => {
    const screen = render(<OtaVersionUrl />)
    fireEvent.press(screen.getByText(label))
    expect(screen.getByPlaceholderText(placeholder).props.value).toBe(url)

    await act(async () => fireEvent.press(screen.getByText("Save & Test URL")))
    expect(global.fetch).toHaveBeenCalledWith(url, expect.objectContaining({method: "GET"}))
    expect(engine.settings.get(SETTINGS.ota_manifest_override_mentra_live.key)).toBe(url)
    expect(engine.settings.get(SETTINGS.ota_manifest_override_mentra_live_2.key)).toBeNull()
    expect(engine.settings.get(SETTINGS.saved_ota_version_urls.key)).toEqual([])
  },
)

it("does not offer to remove a preset on long press", () => {
  const screen = render(<OtaVersionUrl />)
  fireEvent(screen.getByText(translate("debug:otaPresetBatch3April")), "longPress")
  expect(mockAlert).not.toHaveBeenCalled()
})

const INDEX = {
  releaseVersion: "1",
  mentra_live: {url: "https://cdn.example/live.json", sha256: "a".repeat(64)},
  mentra_live_2: {url: "https://cdn.example/live2.json", sha256: "b".repeat(64)},
}

async function save(screen: ReturnType<typeof render>, url: string, manifest: unknown) {
  jest.spyOn(global, "fetch").mockResolvedValue({ok: true, status: 200, json: async () => manifest} as Response)
  fireEvent.changeText(screen.getByPlaceholderText(placeholder), url)
  await act(async () => fireEvent.press(screen.getByText("Save & Test URL")))
}

it("sets both models from an index, then one model from its own manifest, keeping the other", async () => {
  const screen = render(<OtaVersionUrl />)
  await save(screen, "https://cdn.example/index.json", INDEX)
  expect(engine.settings.get(SETTINGS.ota_manifest_override_mentra_live.key)).toBe("https://cdn.example/index.json")
  expect(engine.settings.get(SETTINGS.ota_manifest_override_mentra_live_2.key)).toBe("https://cdn.example/index.json")

  await save(screen, "https://cdn.example/live2-older.json", {product: "mentra-live-2", releaseVersion: "0"})
  expect(engine.settings.get(SETTINGS.ota_manifest_override_mentra_live.key)).toBe("https://cdn.example/index.json")
  expect(engine.settings.get(SETTINGS.ota_manifest_override_mentra_live_2.key)).toBe(
    "https://cdn.example/live2-older.json",
  )
  expect(screen.getByText("Mentra Live 2: https://cdn.example/live2-older.json")).toBeTruthy()
})

it("resets one model, or both", async () => {
  const screen = render(<OtaVersionUrl />)
  await save(screen, "https://cdn.example/index.json", INDEX)
  await act(async () => fireEvent.press(screen.getByLabelText("Reset Mentra Live 2 OTA manifest")))
  expect(engine.settings.get(SETTINGS.ota_manifest_override_mentra_live.key)).toBe("https://cdn.example/index.json")
  expect(engine.settings.get(SETTINGS.ota_manifest_override_mentra_live_2.key)).toBeNull()
  expect(screen.queryByLabelText("Reset Mentra Live 2 OTA manifest")).toBeNull()

  await act(async () => fireEvent.press(screen.getByText("common:reset")))
  expect(engine.settings.get(SETTINGS.ota_manifest_override_mentra_live.key)).toBeNull()
  expect(screen.queryByLabelText("Reset Mentra Live OTA manifest")).toBeNull()
})

it("shows Mentra Dev's build-time default for a model with no override", async () => {
  process.env.EXPO_PUBLIC_OTA_MANIFEST_URL_OVERRIDE = "https://ota.example.com/pr-build.json"
  try {
    await engine.settings.setManyLocal({
      [SETTINGS.ota_manifest_override_mentra_live.key]: "https://cdn.example/live.json",
    })
    const screen = render(<OtaVersionUrl />)
    expect(screen.getByText("Mentra Live: https://cdn.example/live.json")).toBeTruthy()
    expect(screen.getByText("Mentra Live 2: https://ota.example.com/pr-build.json (this build's default)")).toBeTruthy()
  } finally {
    delete process.env.EXPO_PUBLIC_OTA_MANIFEST_URL_OVERRIDE
  }
})
