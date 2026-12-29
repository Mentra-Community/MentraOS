import {engine} from "@mentra/engine"

import {offlineLaunchParams} from "@/components/miniapp/hostedRouteParams"
import {shouldHideMiniapp} from "@/constants/miniapps"
import {FEEDBACK_ROUTE, openFeedback} from "@/services/bugReport/openFeedback"
import {openInstalledMiniapp} from "@/services/miniapps/miniappInstallFlow"

const mockPush = jest.fn()

jest.mock("expo-router", () => ({useLocalSearchParams: () => ({})}))
jest.mock("@mentra/engine", () => ({engine: {miniapps: {list: jest.fn()}}}))
jest.mock("@/constants/miniapps", () => ({feedbackPackageName: "com.mentra.feedback", shouldHideMiniapp: jest.fn()}))
jest.mock("@/services/miniapps/miniappInstallFlow", () => ({openInstalledMiniapp: jest.fn()}))
jest.mock("@/stores/navigation", () => ({useNavigationStore: {getState: () => ({push: mockPush})}}))

describe("openFeedback", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(engine.miniapps.list).mockReturnValue([{packageName: "com.mentra.feedback"}] as any)
    jest.mocked(shouldHideMiniapp).mockReturnValue(false)
  })

  it("opens the Feedback miniapp, whose form then knows where it was opened from", async () => {
    let opened: unknown
    jest.mocked(openInstalledMiniapp).mockImplementation(async () => {
      opened = offlineLaunchParams("com.mentra.feedback")
      return true
    })
    await openFeedback({triggerSource: "settings", sourceRoute: "/miniapps/settings/main", triggerReason: undefined})
    expect(openInstalledMiniapp).toHaveBeenCalledWith("com.mentra.feedback")
    expect(opened).toEqual({triggerSource: "settings", sourceRoute: "/miniapps/settings/main"})
    expect(mockPush).not.toHaveBeenCalled()
  })

  it("leaves nothing for a later opening when this one is refused", async () => {
    jest.mocked(openInstalledMiniapp).mockResolvedValue(false)
    await openFeedback({triggerSource: "settings"})
    expect(offlineLaunchParams("com.mentra.feedback")).toBeUndefined()
  })

  it("opens the form as a screen of the app where the build leaves Feedback out", async () => {
    jest.mocked(shouldHideMiniapp).mockReturnValue(true)
    await openFeedback({triggerSource: "settings"})
    expect(mockPush).toHaveBeenCalledWith(FEEDBACK_ROUTE, {triggerSource: "settings"})
    expect(openInstalledMiniapp).not.toHaveBeenCalled()

    jest.mocked(shouldHideMiniapp).mockReturnValue(false)
    jest.mocked(engine.miniapps.list).mockReturnValue([])
    await openFeedback({triggerSource: "settings"})
    expect(mockPush).toHaveBeenCalledTimes(2)
    expect(openInstalledMiniapp).not.toHaveBeenCalled()
  })
})
