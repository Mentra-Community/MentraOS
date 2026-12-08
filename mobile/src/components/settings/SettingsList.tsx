import type {ReactNode} from "react"
import {TextStyle, View, ViewStyle} from "react-native"

import {Switch, Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {ThemedStyle} from "@/theme"

/**
 * A quiet settings page: groups under small headings, each row a label with its control, and no cards around the
 * rows. Its sizes are here, in one place.
 */
export const SETTINGS_LIST = {
  /** Between a page's groups, and between a group's rows. */
  groupGap: 28,
  rowGap: 18,
  label: {fontSize: 15, lineHeight: 20},
  heading: {fontSize: 11, lineHeight: 14, letterSpacing: 1.5},
} as const

/** A group of rows under a small heading. */
export function SettingsGroup({title, children}: {title: string; children: ReactNode}) {
  const {themed} = useAppTheme()
  return (
    <View style={$group}>
      {/* The heading is drawn in capitals; a screen reader and the routines read it as written. */}
      <Text weight="bold" text={title} accessibilityLabel={title} style={themed($heading)} />
      {children}
    </View>
  )
}

interface SettingsSwitchRowProps {
  label: string
  tag?: string
  value: boolean
  onValueChange: (value: boolean) => void
  disabled?: boolean
}

/** A label with its switch on the same line. */
export function SettingsSwitchRow({label, tag, value, onValueChange, disabled = false}: SettingsSwitchRowProps) {
  return (
    <View style={[$inlineRow, disabled && $disabled]}>
      <SettingsLabel label={label} tag={tag} />
      <Switch accessibilityLabel={label} value={value} onValueChange={onValueChange} disabled={disabled} />
    </View>
  )
}

/** A fact, not a setting: its name, and its value at the end of the line. */
export function SettingsStat({label, value}: {label: string; value: string}) {
  const {themed} = useAppTheme()
  return (
    <View style={$statRow}>
      <SettingsLabel label={label} />
      <Text text={value} style={themed($stat)} />
    </View>
  )
}

function SettingsLabel({label, tag}: {label: string; tag?: string}) {
  const {themed} = useAppTheme()
  return (
    <View style={$label}>
      <Text weight="medium" text={label} style={themed($labelText)} />
      {tag !== undefined && <Text weight="bold" text={tag} style={themed($tag)} />}
    </View>
  )
}

const $group: ViewStyle = {
  gap: SETTINGS_LIST.rowGap,
}

const $heading: ThemedStyle<TextStyle> = ({colors}) => ({
  ...SETTINGS_LIST.heading,
  color: colors.muted_foreground,
  textTransform: "uppercase",
})

const $disabled: ViewStyle = {opacity: 0.4}

const $inlineRow: ViewStyle = {
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  minHeight: 32,
}

const $statRow: ViewStyle = {
  flexDirection: "row",
  alignItems: "baseline",
  justifyContent: "space-between",
  gap: 16,
}

const $label: ViewStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 6,
  flexShrink: 1,
}

// Every row's label is one size and one weight, whether it names a setting or a fact.
const $labelText: ThemedStyle<TextStyle> = ({colors}) => ({
  ...SETTINGS_LIST.label,
  color: colors.foreground,
  flexShrink: 1,
})

const $stat: ThemedStyle<TextStyle> = ({colors}) => ({
  ...SETTINGS_LIST.label,
  color: colors.muted_foreground,
  fontVariant: ["tabular-nums"],
})

const $tag: ThemedStyle<TextStyle> = ({colors}) => ({
  fontSize: 10,
  lineHeight: 14,
  letterSpacing: 0.6,
  textTransform: "uppercase",
  color: colors.muted_foreground,
  backgroundColor: colors.primary_foreground,
  borderRadius: 6,
  overflow: "hidden",
  paddingHorizontal: 6,
  paddingVertical: 2,
})
