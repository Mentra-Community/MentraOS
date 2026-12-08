import {engine, SETTINGS} from "@mentra/engine"

import {isGlassesModelAllowedByDeployment} from "@/services/deployment/glassesPolicy"
import {unpairSavedGlasses} from "@/utils/pairing/unpairSavedGlasses"

jest.mock("@/services/deployment/glassesPolicy", () => ({isGlassesModelAllowedByDeployment: jest.fn(() => true)}))

describe("unpairSavedGlasses", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(isGlassesModelAllowedByDeployment as jest.Mock).mockReturnValue(true)
  })

  it("clears the pairing identity, then puts the phone in Phone Mode", async () => {
    await unpairSavedGlasses()

    expect(engine.glasses.unpair).toHaveBeenCalled()
    expect(engine.settings.get(SETTINGS.default_wearable.key)).toBeFalsy()
    expect(engine.glasses.connectSimulated).toHaveBeenCalledTimes(1)
  })

  it("leaves the phone without glasses when signing out", async () => {
    await unpairSavedGlasses({phoneMode: false})

    expect(engine.glasses.connectSimulated).not.toHaveBeenCalled()
  })

  it("leaves the phone without glasses where the deployment doesn't allow Phone Mode", async () => {
    ;(isGlassesModelAllowedByDeployment as jest.Mock).mockReturnValue(false)

    await unpairSavedGlasses()

    expect(engine.glasses.connectSimulated).not.toHaveBeenCalled()
  })
})
