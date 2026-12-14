import {render} from "@testing-library/react-native"
import Toast from "react-native-toast-message"

import {GlassesHeatNotice} from "@/effects/GlassesHeatNotice"

let mockStatus: {heat: string}

jest.mock("@/hooks/useEngineSnapshot", () => ({useEngineSnapshot: () => mockStatus}))
jest.mock("react-native-toast-message", () => ({__esModule: true, default: {show: jest.fn()}}))
jest.mock("@/i18n", () => ({
  translate: jest.fn((key: string) => {
    const [namespace, name] = key.split(":")
    return require("@/i18n/en").default[namespace][name]
  }),
}))

describe("glasses heat notice", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockStatus = {heat: "ok"}
  })

  it("tells the person once when the glasses get too hot", () => {
    const screen = render(<GlassesHeatNotice />)
    expect(Toast.show).not.toHaveBeenCalled()

    mockStatus = {heat: "hot"}
    screen.rerender(<GlassesHeatNotice />)
    screen.rerender(<GlassesHeatNotice />)
    expect(Toast.show).toHaveBeenCalledTimes(1)
    expect(Toast.show).toHaveBeenLastCalledWith({
      type: "error",
      text1: "Glasses are too hot. Camera paused until they cool down.",
    })
  })
})
