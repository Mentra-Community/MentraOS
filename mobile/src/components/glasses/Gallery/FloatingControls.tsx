import type {ReactNode} from "react"
import {Platform, StyleProp, TouchableOpacity, ViewStyle} from "react-native"
import {ChevronLeft, Settings} from "lucide-react-native"

import {GALLERY} from "@/components/glasses/Gallery/galleryMetrics"
import GlassView from "@/components/ui/GlassView"
import {useAppTheme} from "@/contexts/ThemeContext"

/**
 * The surface of every control floating at the top of Gallery's screens. It is drawn exactly as the host's capsule
 * beside it is (the app's glass on iOS, and the theme's surface tone on Android, which has no blur, with the same
 * shadow), at every scroll position, so the row of controls always reads as one set, with a hairline edge of its
 * own. Its marks are in the text colour, as the capsule's are.
 */
export function FloatingSurface({
  style,
  children,
  testID,
}: {
  style?: StyleProp<ViewStyle>
  children?: ReactNode
  testID?: string
}) {
  const {theme} = useAppTheme()
  const backgroundColor = Platform.OS === "android" ? theme.colors.primary_foreground : `${theme.colors.background}99`
  return (
    <GlassView testID={testID} transparent={false} style={[{backgroundColor}, $edge, style]}>
      {children}
    </GlassView>
  )
}

// Drawn as outlines whose stroke can be set, to match the weight of the capsule's own marks.
const ROUND_BUTTON_ICONS = {"settings": Settings, "chevron-left": ChevronLeft}

/** A round floating button: a disc at the capsule's height, in a touch target larger than it. */
export function FloatingRoundButton({
  icon,
  onPress,
  accessibilityLabel,
  testID,
}: {
  icon: keyof typeof ROUND_BUTTON_ICONS
  onPress: () => void
  accessibilityLabel: string
  testID?: string
}) {
  const {theme} = useAppTheme()
  const Mark = ROUND_BUTTON_ICONS[icon]
  return (
    <TouchableOpacity
      onPress={onPress}
      style={$touchTarget}
      // The disc is small, beside larger content: a finger landing just outside the target still counts.
      hitSlop={FLOATING_HIT_SLOP}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      testID={testID}>
      <FloatingSurface style={$disc}>
        <Mark size={GALLERY.controlIcon} strokeWidth={GALLERY.controlIconStroke} color={theme.colors.foreground} />
      </FloatingSurface>
    </TouchableOpacity>
  )
}

const FLOATING_HIT_SLOP = 6

/** How far a floating control's touch target reaches beyond the disc drawn in it, on each side. */
export const FLOATING_TOUCH_INSET = (GALLERY.touchTarget - GALLERY.capsule.height) / 2

// A hairline, so the light surface keeps its shape over a photo as bright as it is.
const $edge: ViewStyle = {borderWidth: 1, borderColor: "rgba(0, 0, 0, 0.14)"}

const $touchTarget: ViewStyle = {
  width: GALLERY.touchTarget,
  height: GALLERY.touchTarget,
  justifyContent: "center",
  alignItems: "center",
}

const $disc: ViewStyle = {
  width: GALLERY.capsule.height,
  height: GALLERY.capsule.height,
  borderRadius: GALLERY.capsule.height / 2,
  justifyContent: "center",
  alignItems: "center",
}
