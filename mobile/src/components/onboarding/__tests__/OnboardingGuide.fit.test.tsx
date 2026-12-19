import {fireEvent, render} from "@testing-library/react-native"

import {OnboardingGuide, OnboardingStep} from "@/components/onboarding/OnboardingGuide"

const mockFocusEffectPreventBack = jest.fn()

// --- Heavy / native deps that OnboardingGuide pulls in ---

jest.mock("expo-video", () => {
  const player = {
    loop: false,
    audioMixingMode: "mixWithOthers",
    currentTime: 0,
    duration: 1,
    play: jest.fn(),
    pause: jest.fn(),
    replaceAsync: jest.fn(() => Promise.resolve()),
    addListener: jest.fn(() => ({remove: jest.fn()})),
  }
  return {
    __esModule: true,
    useVideoPlayer: () => player,
    VideoView: () => {
      const {View} = require("react-native")
      return require("react").createElement(View, {testID: "onboarding-video"})
    },
  }
})

jest.mock("expo-image", () => ({
  __esModule: true,
  Image: () => null,
}))

jest.mock("@/components/brands/MentraLogoStandalone", () => ({
  MentraLogoStandalone: () => null,
}))

jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({
    theme: {colors: {primary: "#000", foreground: "#000", background: "#fff", muted_foreground: "#888"}},
  }),
}))

jest.mock("@/contexts/NavigationHistoryContext", () => ({
  focusEffectPreventBack: (callback: () => void) => mockFocusEffectPreventBack(callback),
}))

jest.mock("@/stores/navigation", () => ({
  useNavigationStore: {getState: () => ({clearHistoryAndGoHome: jest.fn()})},
}))

jest.mock("@/components/ignite", () => {
  const {Text: RNText, TouchableOpacity} = require("react-native")
  const React = require("react")
  return {
    Text: ({text, children}: any) => React.createElement(RNText, null, text ?? children),
    Button: ({text, tx, onPress}: any) =>
      React.createElement(TouchableOpacity, {onPress}, React.createElement(RNText, null, text ?? tx)),
    Header: () => null,
    Icon: () => null,
  }
})

const layout = (height: number, width = 382) => ({nativeEvent: {layout: {x: 0, y: 0, width, height}}})

const welcome = (extra: Partial<OnboardingStep> = {}): OnboardingStep[] => [
  {
    type: "image",
    name: "Welcome",
    transition: true,
    title: "Welcome to Mentra",
    subtitle: "Learn how to use miniapps on your glasses",
    ...extra,
  } as OnboardingStep,
]

/** The media's style as drawn, flattened. */
const mediaStyle = (getByTestId: (id: string) => any): Record<string, unknown> =>
  [getByTestId("onboarding-media").props.style].flat(Infinity).reduce((all, part) => ({...all, ...(part || {})}), {})

describe("OnboardingGuide on a short window", () => {
  beforeEach(() => mockFocusEffectPreventBack.mockClear())

  it("sizes the square to the room under the title, so the page fits and the title never scrolls under the header", () => {
    const {getByTestId} = render(<OnboardingGuide autoStart={false} steps={welcome()} />)
    // iPhone Duo folded: 382 pt beside the column, and the page has 470 pt under its header.
    fireEvent(getByTestId("onboarding-scroll"), "layout", layout(470))
    fireEvent(getByTestId("onboarding-step-content"), "layout", layout(136, 334))
    fireEvent(getByTestId("onboarding-media-row"), "layout", layout(382))

    // 470 - (136 + 16 of margin) - 48 for the check row.
    expect(mediaStyle(getByTestId)).toMatchObject({width: 270, aspectRatio: 1, alignSelf: "center"})
  })

  it("clips the media, so the waiting video player beside the square never shows", () => {
    const {getByTestId} = render(<OnboardingGuide autoStart={false} steps={welcome()} />)
    // An iPad: the square is far narrower than the page, with room on both sides of it.
    fireEvent(getByTestId("onboarding-scroll"), "layout", layout(900))
    fireEvent(getByTestId("onboarding-step-content"), "layout", layout(136, 1000))
    fireEvent(getByTestId("onboarding-media-row"), "layout", layout(1048, 1048))

    expect(mediaStyle(getByTestId)).toMatchObject({alignSelf: "center", overflow: "hidden"})
  })

  it("keeps the full-width square where it fits", () => {
    const {getByTestId} = render(<OnboardingGuide autoStart={false} steps={welcome()} />)
    fireEvent(getByTestId("onboarding-scroll"), "layout", layout(700))
    fireEvent(getByTestId("onboarding-step-content"), "layout", layout(136, 334))
    fireEvent(getByTestId("onboarding-media-row"), "layout", layout(382))

    expect(mediaStyle(getByTestId)).toMatchObject({width: "100%", aspectRatio: 1})
    expect(mediaStyle(getByTestId).alignSelf).toBeUndefined()
  })

  it("lets a step with more to read under its media scroll instead", () => {
    const {getByTestId} = render(
      <OnboardingGuide autoStart={false} steps={welcome({details: [{title: "Tap", description: "Open a miniapp"}]})} />,
    )
    fireEvent(getByTestId("onboarding-scroll"), "layout", layout(470))
    fireEvent(getByTestId("onboarding-step-content"), "layout", layout(136, 334))
    fireEvent(getByTestId("onboarding-media-row"), "layout", layout(382))

    expect(mediaStyle(getByTestId)).toMatchObject({width: "100%"})
  })
})
