import {render} from "@testing-library/react-native"
// eslint-disable-next-line no-restricted-imports -- the namespace is only for spying on useColorScheme; Text and StyleSheet are unused
import * as ReactNative from "react-native"
import {Uniwind} from "uniwind"

import {engine, SETTINGS} from "@mentra/engine"
import {ThemeProvider, useAppTheme} from "@/contexts/ThemeContext"

jest.mock("expo-system-ui", () => ({setBackgroundColorAsync: jest.fn()}))
jest.mock("expo-navigation-bar", () => ({setStyle: jest.fn()}))
jest.mock("uniwind", () => ({Uniwind: {setTheme: jest.fn()}}))

/** Every theme the tree rendered with, in order. */
function renderThemes(systemScheme: "light" | "dark"): string[] {
  jest.spyOn(ReactNative, "useColorScheme").mockReturnValue(systemScheme)
  const seen: string[] = []
  function Probe() {
    seen.push(useAppTheme().themeContext as string)
    return null
  }
  render(
    <ThemeProvider>
      <Probe />
    </ThemeProvider>,
  )
  return seen
}

describe("ThemeProvider", () => {
  afterEach(() => jest.restoreAllMocks())

  it("renders light from the first frame when the OS is dark and the setting is the default", async () => {
    await engine.settings.set(SETTINGS.theme_preference.key, "light", false)
    expect(renderThemes("dark")).toEqual(["light"])
    expect(Uniwind.setTheme).toHaveBeenLastCalledWith("light")
  })

  it("follows the OS from the first frame when the setting is system", async () => {
    await engine.settings.set(SETTINGS.theme_preference.key, "system", false)
    expect(renderThemes("dark")).toEqual(["dark"])
    expect(Uniwind.setTheme).toHaveBeenLastCalledWith("system")
  })

  it("renders dark from the first frame when the setting is dark", async () => {
    await engine.settings.set(SETTINGS.theme_preference.key, "dark", false)
    expect(renderThemes("light")).toEqual(["dark"])
    expect(Uniwind.setTheme).toHaveBeenLastCalledWith("dark")
  })
})
