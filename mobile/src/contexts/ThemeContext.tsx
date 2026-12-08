import {createContext, FC, useCallback, useContext, useLayoutEffect, useMemo} from "react"
import * as SystemUI from "expo-system-ui"
import {Platform, StyleProp, useColorScheme} from "react-native"
import * as NavigationBar from "expo-navigation-bar"
import {Uniwind} from "uniwind"

import {useSetting, SETTINGS} from "@mentra/engine"
import {type Theme, type ThemeContexts, type ThemedStyle, type ThemedStyleArray, lightTheme, darkTheme} from "@/theme"

export type ThemeType = "light" | "dark" | "system"

const toThemeType = (preference: unknown): ThemeType =>
  preference === "light" || preference === "dark" ? preference : "system"

/**
 * Make Uniwind's class styles and the native night mode follow a theme
 * preference. "light"/"dark" pin it (Uniwind passes the pin to
 * Appearance.setColorScheme, which sets AppCompat's night mode on Android and
 * the window style on iOS, so system bars and native views match); "system"
 * clears the pin so it follows the OS.
 *
 * Called at boot, before the first React render, so the first frame the app
 * draws is already in its final theme, and again when the provider mounts or
 * the setting changes. It always reapplies: a new Android activity on a live JS
 * runtime starts back in the native default (light, see app.config.ts).
 */
export function applyThemePreference(preference: unknown): void {
  Uniwind.setTheme(toThemeType(preference))
}

const ThemeContext = createContext<ThemeContexts>(undefined)

const themeNameToTheme = (name: ThemeContexts): Theme => (name === "dark" ? darkTheme : lightTheme)

export const ThemeProvider: FC<{children: React.ReactNode}> = ({children}) => {
  const [savedTheme] = useSetting(SETTINGS.theme_preference.key)
  const preference = toThemeType(savedTheme)
  // With "system", the pin is cleared, so this is the OS scheme; with a pinned
  // preference it already reports the pin.
  const colorScheme = useColorScheme()
  const scheme: "light" | "dark" = preference === "system" ? (colorScheme === "dark" ? "dark" : "light") : preference

  // Layout effects run before the frame is drawn, so a changed setting never
  // paints a frame in the old theme.
  // Uniwind does not follow the phone by itself: in "system" it reads the
  // phone's scheme when told, so it is told again whenever the scheme changes.
  useLayoutEffect(() => {
    applyThemePreference(preference)
  }, [preference, colorScheme])

  useLayoutEffect(() => {
    console.log(`THEME: ${preference} preference, ${scheme} in effect`)
    // Root view background (shown behind screens during transitions and the
    // keyboard) and the Android navigation bar buttons. Each screen's <Screen>
    // sets the status bar style itself.
    SystemUI.setBackgroundColorAsync(themeNameToTheme(scheme).colors.background)
    if (Platform.OS === "android") {
      NavigationBar.setStyle(scheme)
    }
  }, [scheme]) // eslint-disable-line react-hooks/exhaustive-deps -- preference is only logged

  return <ThemeContext.Provider value={scheme}>{children}</ThemeContext.Provider>
}

interface UseAppThemeValue {
  theme: Theme
  themeContext: ThemeContexts
  themed: <T>(styleOrStyleFn: ThemedStyle<T> | StyleProp<T> | ThemedStyleArray<T>) => T
}

export const useAppTheme = (): UseAppThemeValue => {
  const themeContext: ThemeContexts = useContext(ThemeContext) ?? "light"
  const themeVariant: Theme = useMemo(() => themeNameToTheme(themeContext), [themeContext])

  const themed = useCallback(
    <T,>(styleOrStyleFn: ThemedStyle<T> | StyleProp<T> | ThemedStyleArray<T>) => {
      const flatStyles = [styleOrStyleFn].flat(3)
      const stylesArray = flatStyles.map((f) => {
        if (typeof f === "function") {
          return (f as ThemedStyle<T>)(themeVariant)
        } else {
          return f
        }
      })

      return Object.assign({}, ...stylesArray) as T
    },
    [themeVariant],
  )

  return {
    theme: themeVariant,
    themeContext,
    themed,
  }
}
