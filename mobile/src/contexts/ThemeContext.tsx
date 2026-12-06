import {createContext, FC, ReactNode, useCallback, useContext, useEffect, useMemo, useState} from "react"
import * as SystemUI from "expo-system-ui"
import {ColorSchemeName, Platform, StyleProp, useColorScheme} from "react-native"
import * as NavigationBar from "expo-navigation-bar"

import {useSetting, SETTINGS} from "@mentra/engine"
import {type Theme, type ThemeContexts, type ThemedStyle, type ThemedStyleArray, lightTheme, darkTheme} from "@/theme"
import {setStatusBarStyle} from "expo-status-bar"
import {BgTimer} from "@mentra/engine"
import {Uniwind} from "uniwind"

type ThemeContextType = {
  themeScheme: ThemeContexts
  setThemeContextOverride: (newTheme: ThemeContexts) => void
}

const ThemeContext = createContext<ThemeContextType>({
  themeScheme: undefined,
  setThemeContextOverride: (_newTheme: ThemeContexts) => {
    console.error("Tried to call setThemeContextOverride before the ThemeProvider was initialized")
  },
})

const themeNameToTheme = (name: ColorSchemeName): Theme => (name === "dark" ? darkTheme : lightTheme)

export type ThemeType = "light" | "dark" | "system"

/**
 * The theme preference is told to the OS, so it draws the status bar, alerts, keyboards and pickers
 * for the app's theme rather than the phone's.
 *
 * Uniwind's setTheme calls Appearance.setColorScheme: "light" and "dark" set the app's windows to
 * that style (on Android, the app's night mode), and "system" clears it so the phone's own setting
 * shows through. Light and Dark take effect at once; only System waits for the OS to report the
 * phone's scheme, since setColorScheme does not notify useColorScheme() itself.
 */
export const ThemeProvider: FC<{children: ReactNode}> = ({children}) => {
  const colorScheme = useColorScheme()
  const [overrideTheme, setTheme] = useState<ThemeContexts>(undefined)
  const [savedTheme] = useSetting<ThemeType>(SETTINGS.theme_preference.key)

  const setThemeContextOverride = useCallback((newTheme: ThemeContexts) => {
    setTheme(newTheme)
  }, [])

  const preference: ThemeType = savedTheme === "light" || savedTheme === "dark" ? savedTheme : "system"
  const systemScheme = colorScheme === "dark" ? "dark" : "light"
  const themeScheme: ThemeContexts = overrideTheme || (preference === "system" ? systemScheme : preference)

  // Uniwind does not follow the phone by itself: in "system" it reads the phone's scheme when told,
  // so it is told again whenever the scheme changes.
  useEffect(() => {
    Uniwind.setTheme(preference)
  }, [preference, colorScheme])

  useEffect(() => {
    console.log(`THEME: ${preference} preference, ${themeScheme} in effect`)
    // somehow this helps with getting the status bar style to update:
    const timer = BgTimer.setTimeout(() => {
      setStatusBarStyle(themeScheme === "dark" ? "light" : "dark", true)
      SystemUI.setBackgroundColorAsync(themeNameToTheme(themeScheme).colors.background)
      if (Platform.OS === "android") {
        NavigationBar.setStyle(themeScheme)
      }
    }, 1000)
    return () => BgTimer.clearTimeout(timer)
  }, [themeScheme]) // eslint-disable-line react-hooks/exhaustive-deps -- preference is only logged

  return <ThemeContext.Provider value={{themeScheme, setThemeContextOverride}}>{children}</ThemeContext.Provider>
}

interface UseAppThemeValue {
  setThemeContextOverride: (newTheme: ThemeContexts) => void
  theme: Theme
  themeContext: ThemeContexts
  themed: <T>(styleOrStyleFn: ThemedStyle<T> | StyleProp<T> | ThemedStyleArray<T>) => T
}

export const useAppTheme = (): UseAppThemeValue => {
  const context = useContext(ThemeContext)
  if (!context) {
    throw new Error("useTheme must be used within a ThemeProvider")
  }

  const {themeScheme: overrideTheme, setThemeContextOverride} = context

  const themeContext: ThemeContexts = useMemo(() => overrideTheme || "dark", [overrideTheme])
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
    setThemeContextOverride,
    theme: themeVariant,
    themeContext,
    themed,
  }
}
