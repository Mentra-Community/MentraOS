import {requireNativeView} from "expo"
import * as React from "react"
import {Platform, type StyleProp, StyleSheet, type ViewProps, type ViewStyle} from "react-native"

import {type SideColumnBarViewProps} from "./Crust.types"

const NativeView: React.ComponentType<SideColumnBarViewProps & ViewProps> | null =
  Platform.OS === "ios" ? requireNativeView("Crust", "SideColumnBarView") : null

/**
 * The app's own controls in the status column at the side of the screen (iPhone Duo folded, or opened in landscape),
 * as the system's own bar's buttons: the system puts them in the column, under the status items and clear of the
 * camera, moves them when the camera's housing grows, and folds them into an overflow menu when the column is short.
 * `back` is the leading item, at the top; `groups` follow it, first at the top. Every touch but those on its buttons
 * goes through. `onBarEdge` says on which side the system draws the column, or null where it draws none. Mount it
 * filling the window, over what the buttons go above. Nothing on Android.
 */
export default function SideColumnBarView({style, ...props}: SideColumnBarViewProps & {style?: StyleProp<ViewStyle>}) {
  if (!NativeView) return null
  return <NativeView pointerEvents="box-none" style={[StyleSheet.absoluteFill, style]} {...props} />
}
