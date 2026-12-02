import {engine} from "@mentra/engine"

import {initI18n} from "@/i18n"

import {installRunningUpdateFailureToast, presentRunningUpdateFailure} from "./runningUpdateFailureToast"

const mockToast = jest.fn()
jest.mock("react-native-toast-message", () => ({
  __esModule: true,
  default: {show: (...args: unknown[]) => mockToast(...args)},
}))

beforeAll(async () => {
  await initI18n()
})

describe("running update failure toast", () => {
  it("shows the failure as a toast with the version the user keeps", () => {
    presentRunningUpdateFailure({packageName: "com.acme.notes", displayName: "Notes", installedVersion: "1.0.0"})
    expect(mockToast).toHaveBeenCalledWith({
      type: "error",
      text1: "Couldn't update Notes. You're still on version 1.0.0.",
    })
  })

  it("subscribes to the engine's failures and unsubscribes", () => {
    const off = jest.fn()
    jest.mocked(engine.miniapps.onUpdateFailed).mockReturnValueOnce(off)
    const uninstall = installRunningUpdateFailureToast()
    expect(engine.miniapps.onUpdateFailed).toHaveBeenCalledWith(presentRunningUpdateFailure)
    uninstall()
    expect(off).toHaveBeenCalled()
  })
})
