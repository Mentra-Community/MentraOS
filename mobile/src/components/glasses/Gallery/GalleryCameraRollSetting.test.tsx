import {act, fireEvent, render, screen} from "@testing-library/react-native"

import {GalleryCameraRollSetting} from "@/components/glasses/Gallery/GalleryCameraRollSetting"

const mockSummary = {
  enabled: true,
  total: 0,
  exported: 0,
  pending: 0,
  failed: 0,
  blockedPermission: 0,
  blockedPolicy: 0,
  fullAccessRequired: 0,
  missing: 0,
  bytesPending: 0,
  isRunning: false,
}
const mockRetryNow = jest.fn(async () => {})
const mockShowBlocked = jest.fn(async () => {})
let mockToggle: Record<string, unknown> = {}

jest.mock("@/components/settings/SettingsList", () => ({
  SettingsSwitchRow: (props: Record<string, unknown>) => {
    mockToggle = props
    return null
  },
}))
jest.mock("@/services/dataProtection", () => ({
  appDataProtection: () => ({showBlocked: () => mockShowBlocked()}),
}))
jest.mock("@mentra/engine-host-internal", () => ({
  cameraRollExportCoordinator: {
    subscribe: () => () => {},
    initialize: async () => {},
    getSummary: () => mockSummary,
    retryNow: () => mockRetryNow(),
  },
  gallerySettingsService: {getSettings: async () => ({autoSaveToCameraRoll: mockSummary.enabled})},
}))

const open = async (summary: Partial<typeof mockSummary>) => {
  Object.assign(mockSummary, {
    enabled: true,
    total: 0,
    exported: 0,
    pending: 0,
    failed: 0,
    missing: 0,
    blockedPermission: 0,
    blockedPolicy: 0,
    isRunning: false,
  })
  Object.assign(mockSummary, summary)
  render(<GalleryCameraRollSetting />)
  await act(async () => {})
}

test("the switch is a row with its label and no description under it", async () => {
  await open({})

  expect(mockToggle).toMatchObject({label: "glasses:saveToCameraRoll", value: true})
  expect(mockToggle.subtitle).toBeUndefined()
})

test.each([
  ["off", {enabled: false}],
  ["on with nothing saved yet", {}],
  ["on with everything saved", {total: 4, exported: 4}],
])("there is no line of text under the toggle while automatic saving is %s", async (_name, summary) => {
  await open(summary)

  expect(screen.queryByText(/./)).toBeNull()
})

test("saving that is under way is reported", async () => {
  await open({total: 4, exported: 2, pending: 2, isRunning: true})

  expect(screen.getByText("Saving 2 items to your camera roll.")).toBeTruthy()
  expect(screen.queryByText("Retry")).toBeNull()
})

test("a failed save is reported with its retry", async () => {
  await open({total: 4, exported: 3, failed: 1})

  expect(screen.getByText("1 item needs another export attempt.")).toBeTruthy()
  fireEvent.press(screen.getByText("Retry"))
  expect(mockRetryNow).toHaveBeenCalledTimes(1)
})

test("items the organization's policy keeps out are reported, with Microsoft's explanation", async () => {
  await open({total: 3, exported: 1, blockedPolicy: 2, failed: 1})

  expect(screen.getByText("glasses:saveToCameraRollBlockedByPolicy")).toBeTruthy()
  expect(screen.queryByText("Retry")).toBeNull()
  fireEvent.press(screen.getByText("glasses:saveToCameraRollPolicyLearnMore"))
  expect(mockShowBlocked).toHaveBeenCalledTimes(1)
})
