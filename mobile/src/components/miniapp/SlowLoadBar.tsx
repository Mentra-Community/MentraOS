/**
 * SlowLoadBar — a thin progress line at the top of a miniapp screen whose page is slow to draw, like a browser's. It
 * shows nothing for the first second, so a page that draws quickly never shows it, and after that a short segment
 * slides across the top so the screen never looks frozen.
 */
import {useEffect, useState} from "react"
import {useWindowDimensions, View} from "react-native"
import Animated, {Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming} from "react-native-reanimated"

import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import {useAppTheme} from "@/contexts/ThemeContext"

/** How long a page may take to draw before the bar shows. */
const SHOW_AFTER_MS = 1000
const HEIGHT = 2

export default function SlowLoadBar() {
  const {theme} = useAppTheme()
  const insets = useSaferAreaInsets()
  const {width} = useWindowDimensions()
  const [shown, setShown] = useState(false)
  const x = useSharedValue(0)

  useEffect(() => {
    const timer = setTimeout(() => setShown(true), SHOW_AFTER_MS)
    return () => clearTimeout(timer)
  }, [])
  useEffect(() => {
    if (shown) x.value = withRepeat(withTiming(1, {duration: 1100, easing: Easing.inOut(Easing.quad)}), -1, false)
  }, [shown, x])

  const segment = width * 0.3
  const style = useAnimatedStyle(() => ({transform: [{translateX: -segment + x.value * (width + segment)}]}))
  if (!shown) return null
  return (
    <View
      pointerEvents="none"
      style={{position: "absolute", top: insets.top, left: 0, right: 0, height: HEIGHT, overflow: "hidden"}}>
      <Animated.View
        style={[{width: segment, height: HEIGHT, borderRadius: 1, backgroundColor: theme.colors.primary}, style]}
      />
    </View>
  )
}
