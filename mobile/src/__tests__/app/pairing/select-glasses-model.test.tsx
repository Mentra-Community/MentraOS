import {act, fireEvent, render} from "@testing-library/react-native"
import type {ReactNode} from "react"

import SelectGlassesModelScreen from "@/app/pairing/select-glasses-model"
import {useNavigationStore} from "@/stores/navigation"
import {preparePairingScan} from "@/utils/pairing/preparePairingScan"
import {deploymentStore} from "@/services/deployment"

jest.mock("@mentra/engine", () => ({
  DeviceTypes: {
    LIVE: "Mentra Live",
    G1: "Even Realities G1",
    G2: "Even Realities G2",
    AR99: "AR99",
    MACH1: "Mentra Mach1",
    Z100: "Vuzix Z100",
    NEX: "Mentra Nex",
    NIMO: "Nimo",
  },
  SETTINGS: {super_mode: {key: "super_mode"}},
  isMentraLive: (model: string) => model === "Mentra Live" || model === "Mentra Live 2",
  useSetting: () => [mockSuperMode],
}))

let mockSuperMode = false

jest.mock("@/stores/navigation", () => ({
  useNavigationStore: {getState: jest.fn()},
}))

jest.mock("@/services/deployment", () => ({
  deploymentStore: {getActive: jest.fn()},
}))

jest.mock("@/utils/pairing/preparePairingScan", () => ({
  preparePairingScan: jest.fn(),
}))

jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: {colors: {text: "#000"}, spacing: {s4: 16}}}),
}))

jest.mock("@/utils/getGlassesImage", () => ({
  AR99_MODEL_OPTIONS: [
    {
      key: "xingyi_ar99",
      deviceModel: "AR99",
      projectName: "AR99",
      manufacturerName: "Xingyi Intelligent",
      displayName: "Xingyi AR99",
      imageSource: 1,
    },
  ],
  getGlassesImage: jest.fn(() => 1),
}))

jest.mock("@/components/ignite", () => {
  const {Text: RNText, View} = require("react-native")
  return {
    Header: () => <View />,
    Text: ({text}: {text?: string}) => <RNText>{text}</RNText>,
  }
})

jest.mock("@/components/ignite/Screen", () => {
  const {View} = require("react-native")
  return {Screen: ({children}: {children: ReactNode}) => <View>{children}</View>}
})

jest.mock("@/components/ui/GlassView", () => {
  const {View} = require("react-native")
  function MockGlassView({children}: {children: ReactNode}) {
    return <View>{children}</View>
  }
  return MockGlassView
})

jest.mock("@/components/ui/Spacer", () => ({
  Spacer: () => null,
}))

jest.mock("@/components/brands/EvenRealitiesLogo", () => ({EvenRealitiesLogo: () => null}))
jest.mock("@/components/brands/MentraLogo", () => ({MentraLogo: () => null}))
jest.mock("@/components/brands/MentraLogoStandalone", () => ({MentraLogoStandalone: () => null}))
jest.mock("@/components/brands/NimoLogo", () => ({NimoLogo: () => null}))
jest.mock("@/components/brands/VuzixLogo", () => ({VuzixLogo: () => null}))
jest.mock("@/components/brands/XingyiLogo", () => ({XingyiLogo: () => null}))

describe("glasses model selection", () => {
  const push = jest.fn()
  const goBack = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    mockSuperMode = false
    ;(useNavigationStore.getState as jest.Mock).mockReturnValue({push, goBack})
    ;(preparePairingScan as jest.Mock).mockResolvedValue(true)
    ;(deploymentStore.getActive as jest.Mock).mockReturnValue({
      kind: "consumer",
      source: "embedded",
      manifest: {glasses: {allowedModelsOverride: null}},
    })
  })

  it("prepares permissions and opens the scan directly for Mentra Live", async () => {
    const {getByTestId} = render(<SelectGlassesModelScreen />)

    await act(async () => {
      fireEvent.press(getByTestId("pairing-model-mentra_live"))
    })

    expect(preparePairingScan).toHaveBeenCalledWith("Mentra Live")
    expect(push).toHaveBeenCalledWith("/pairing/scan", {deviceModel: "Mentra Live"})
  })

  it("keeps the existing prep flow for other glasses", () => {
    const {getByTestId} = render(<SelectGlassesModelScreen />)

    fireEvent.press(getByTestId("pairing-model-evenrealities_g2"))

    expect(preparePairingScan).not.toHaveBeenCalled()
    expect(push).toHaveBeenCalledWith("/pairing/prep", {
      deviceModel: "Even Realities G2",
      ar99ProjectName: undefined,
    })
  })

  it("exposes native accessibility activation on the labeled model button", async () => {
    const {getByRole} = render(<SelectGlassesModelScreen />)
    const model = getByRole("button", {name: "Mentra Live"})

    await act(async () => {
      fireEvent(model, "accessibilityTap")
    })

    expect(preparePairingScan).toHaveBeenCalledTimes(1)
    expect(preparePairingScan).toHaveBeenCalledWith("Mentra Live")
    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith("/pairing/scan", {deviceModel: "Mentra Live"})
  })

  it("keeps denied prerequisites on model selection for accessibility activation", async () => {
    ;(preparePairingScan as jest.Mock).mockResolvedValue(false)
    const {getByRole} = render(<SelectGlassesModelScreen />)

    await act(async () => {
      fireEvent(getByRole("button", {name: "Mentra Live"}), "accessibilityTap")
    })

    expect(preparePairingScan).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()
  })

  it("preserves other models' preparation through accessibility activation", () => {
    const {getByRole} = render(<SelectGlassesModelScreen />)

    fireEvent(getByRole("button", {name: "Even Realities G2"}), "accessibilityTap")

    expect(preparePairingScan).not.toHaveBeenCalled()
    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith("/pairing/prep", {
      deviceModel: "Even Realities G2",
      ar99ProjectName: undefined,
    })
  })

  it("shares the pending guard between touch and accessibility activation", async () => {
    let finishPreparation!: (ready: boolean) => void
    ;(preparePairingScan as jest.Mock).mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finishPreparation = resolve
        }),
    )
    const {getByRole} = render(<SelectGlassesModelScreen />)
    const model = getByRole("button", {name: "Mentra Live"})

    await act(async () => {
      fireEvent(model, "accessibilityTap")
      fireEvent.press(model)
    })
    expect(preparePairingScan).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()

    await act(async () => {
      finishPreparation(true)
    })
    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith("/pairing/scan", {deviceModel: "Mentra Live"})
  })

  it("stays on model selection when pairing prerequisites are denied", async () => {
    ;(preparePairingScan as jest.Mock).mockResolvedValue(false)
    const {getByTestId} = render(<SelectGlassesModelScreen />)

    await act(async () => {
      fireEvent.press(getByTestId("pairing-model-mentra_live"))
    })

    expect(push).not.toHaveBeenCalled()
  })

  const SUPER_MODE_ONLY_KEYS = ["evenrealities_g1", "xingyi_ar99", "vuzix-z100", "mentra_mach1", "mentra_nex", "nimo"]

  it("hides Super Mode only models without Super Mode", () => {
    const {getByTestId, queryByTestId} = render(<SelectGlassesModelScreen />)

    expect(getByTestId("pairing-model-mentra_live")).toBeTruthy()
    expect(getByTestId("pairing-model-evenrealities_g2")).toBeTruthy()
    for (const key of SUPER_MODE_ONLY_KEYS) {
      expect(queryByTestId(`pairing-model-${key}`)).toBeNull()
    }
  })

  it("offers every model in Super Mode", () => {
    mockSuperMode = true
    const {getByTestId} = render(<SelectGlassesModelScreen />)

    for (const key of ["mentra_live", "evenrealities_g2", ...SUPER_MODE_ONLY_KEYS]) {
      expect(getByTestId(`pairing-model-${key}`)).toBeTruthy()
    }
  })

  it("offers NIMO in Super Mode and preserves its pairing preparation", () => {
    mockSuperMode = true
    const {getByTestId} = render(<SelectGlassesModelScreen />)

    fireEvent.press(getByTestId("pairing-model-nimo"))

    expect(push).toHaveBeenCalledWith("/pairing/prep", {
      deviceModel: "Nimo",
      ar99ProjectName: undefined,
    })
    expect(preparePairingScan).not.toHaveBeenCalled()
  })

  it("shows only model ids approved by the workspace manifest", () => {
    ;(deploymentStore.getActive as jest.Mock).mockReturnValue({
      kind: "workspace",
      manifest: {glasses: {allowedModelsOverride: ["mentra-live"]}},
    })
    const {getByTestId, queryByTestId} = render(<SelectGlassesModelScreen />)

    expect(getByTestId("pairing-model-mentra_live")).toBeTruthy()
    expect(queryByTestId("pairing-model-evenrealities_g1")).toBeNull()
    expect(queryByTestId("pairing-model-nimo")).toBeNull()
  })
})
