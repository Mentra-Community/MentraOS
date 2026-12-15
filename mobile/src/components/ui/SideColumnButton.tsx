import type {ReactNode} from "react"
import {Platform, Pressable, type ViewStyle} from "react-native"

import GlassView from "@/components/ui/GlassView"
import {useAppTheme} from "@/contexts/ThemeContext"
import {SIDE_COLUMN_CONTROL} from "@/stores/sideColumn"

/**
 * One button of the capsule: a press anywhere in it, by touch or by a screen reader.
 *
 * React Native's own Pressable, as Home's buttons are: its testID is the identifier of the element accessibility
 * shows. Gesture-handler's puts it on an inner view that the Mentra App on a Mac doesn't show, which left the capsule's
 * buttons there with no identifier.
 */
export function CapsulePressable({
  label,
  testID,
  onPress,
  style,
  children,
}: {
  label: string
  testID: string
  onPress?: () => void
  style: ViewStyle
  children: ReactNode
}) {
  const {theme} = useAppTheme()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
      onAccessibilityTap={onPress}
      accessibilityActions={[{name: "activate"}]}
      onAccessibilityAction={({nativeEvent}) => {
        if (nativeEvent.actionName === "activate") onPress?.()
      }}
      hitSlop={10}
      onPress={onPress}
      style={({pressed}) => [
        pressed && {backgroundColor: theme.colors.input},
        {alignItems: "center", justifyContent: "center"},
        style,
      ]}>
      {children}
    </Pressable>
  )
}

/** A round button of the side column: Back, or a miniapp's action. */
export function SideColumnButton({
  label,
  testID,
  onPress,
  children,
}: {
  label: string
  testID: string
  onPress?: () => void
  children: ReactNode
}) {
  const {theme} = useAppTheme()
  const androidStyle = Platform.OS === "android" ? {backgroundColor: theme.colors.primary_foreground} : undefined
  return (
    <GlassView
      transparent={false}
      className="rounded-full bg-background/60"
      style={[androidStyle, {width: SIDE_COLUMN_CONTROL, height: SIDE_COLUMN_CONTROL}]}>
      <CapsulePressable
        label={label}
        testID={testID}
        onPress={onPress}
        style={{width: SIDE_COLUMN_CONTROL, height: SIDE_COLUMN_CONTROL, borderRadius: SIDE_COLUMN_CONTROL}}>
        {children}
      </CapsulePressable>
    </GlassView>
  )
}
