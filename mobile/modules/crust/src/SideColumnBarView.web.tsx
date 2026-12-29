import type {StyleProp, ViewStyle} from "react-native"

import {type SideColumnBarViewProps} from "./Crust.types"

/** No side column on the web. */
export default function SideColumnBarView(_props: SideColumnBarViewProps & {style?: StyleProp<ViewStyle>}) {
  return null
}
