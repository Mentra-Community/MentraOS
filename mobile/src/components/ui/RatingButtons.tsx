import {View, TouchableOpacity, ViewStyle, TextStyle} from "react-native"

import {Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {ThemedStyle} from "@/theme"

export interface RatingButtonsProps {
  value: number | null
  onValueChange: (value: number) => void
  min?: number
  max?: number
  style?: ViewStyle
}

const RATING_BUTTON_HEIGHT = 56

export function RatingButtons({value, onValueChange, min = 1, max = 5, style}: RatingButtonsProps) {
  const {themed} = useAppTheme()

  const ratings = Array.from({length: max - min + 1}, (_, i) => i + min)

  return (
    <View style={[themed($container), style]}>
      {ratings.map((rating) => (
        <TouchableOpacity
          key={rating}
          style={themed($button(value === rating))}
          onPress={() => onValueChange(rating)}
          activeOpacity={0.7}>
          <Text style={themed($buttonText(value === rating))} weight="semibold" text={rating.toString()} />
        </TouchableOpacity>
      ))}
    </View>
  )
}

const $container: ThemedStyle<ViewStyle> = ({spacing}) => ({
  flexDirection: "row",
  justifyContent: "space-between",
  gap: spacing.s2,
})

const $button: (selected: boolean) => ThemedStyle<ViewStyle> =
  (selected) =>
  ({colors}) => ({
    flex: 1,
    // A fixed height, not a square: on a wide window five squares would each be as tall as they are wide.
    height: RATING_BUTTON_HEIGHT,
    minWidth: 44,
    borderRadius: RATING_BUTTON_HEIGHT / 2,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: selected ? colors.primary : colors.background,
    borderWidth: 1,
    borderColor: colors.border,
  })

const $buttonText: (selected: boolean) => ThemedStyle<TextStyle> =
  (selected) =>
  ({colors}) => ({
    fontSize: 16,
    color: selected ? colors.background : colors.text,
  })
