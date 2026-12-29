import {TouchableOpacity} from "react-native"

import {Icon} from "@/components/ignite"
import {translate} from "@/i18n"

export interface PasswordToggleProps {
  /** Whether the password field shows what was typed. */
  shown: boolean
  onToggle: () => void
  color: string
  size?: number
  className?: string
}

/** The eye beside a password field. A screen reader hears what pressing it will do, not the icon. */
export function PasswordToggle({shown, onToggle, color, size = 18, className}: PasswordToggleProps) {
  return (
    <TouchableOpacity
      hitSlop={{top: 16, bottom: 16, left: 16, right: 16}}
      accessibilityRole="button"
      accessibilityLabel={translate(shown ? "common:hidePassword" : "common:showPassword")}
      onPress={onToggle}
      className={className}>
      <Icon name={shown ? "eye" : "eye-off"} size={size} color={color} />
    </TouchableOpacity>
  )
}
