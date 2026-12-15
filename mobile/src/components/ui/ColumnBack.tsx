import {ChevronLeft} from "lucide-react-native"
import {View} from "react-native"

import {SideColumnButton} from "@/components/ui/SideColumnButton"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {
  SIDE_COLUMN_AXIS,
  SIDE_COLUMN_CAPSULE_TOP,
  SIDE_COLUMN_CONTROL,
  SIDE_COLUMN_GAP,
  useSideColumnStore,
} from "@/stores/sideColumn"

/** The round Back button in the side column. */
export function ColumnBack({edge, onPress}: {edge: "left" | "right"; onPress: () => void}) {
  const {theme} = useAppTheme()
  const underCapsule = useSideColumnStore((state) => state.capsules > 0)
  const side = SIDE_COLUMN_AXIS - SIDE_COLUMN_CONTROL / 2
  return (
    <View
      className="absolute z-12"
      style={{
        top: SIDE_COLUMN_CAPSULE_TOP + (underCapsule ? SIDE_COLUMN_CONTROL * 2 + SIDE_COLUMN_GAP : 0),
        ...(edge === "right" ? {right: side} : {left: side}),
      }}>
      <SideColumnButton label={translate("common:back")} testID="navigation.back" onPress={onPress}>
        <ChevronLeft size={22} color={theme.colors.foreground} />
      </SideColumnButton>
    </View>
  )
}
