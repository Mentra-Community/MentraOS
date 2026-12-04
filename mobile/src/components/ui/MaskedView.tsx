import MaskedViewBase from "@react-native-masked-view/masked-view"
import type {ComponentType, ReactElement} from "react"
import type {ViewProps} from "react-native"

type MaskedViewProps = ViewProps & {
  maskElement: ReactElement
  androidRenderingMode?: "software" | "hardware"
}

/**
 * @react-native-masked-view/masked-view, typed for React Native's strict API: its 0.3.2
 * typings build the class on `NativeMethods`, which React Native no longer exports.
 */
export const MaskedView = MaskedViewBase as unknown as ComponentType<MaskedViewProps>
