import {requireNativeView} from "expo"
import * as React from "react"

import {type CrustViewProps} from "./Crust.types"

const NativeView: React.ComponentType<CrustViewProps> = requireNativeView("Crust")

export default function CrustView(props: CrustViewProps) {
  return <NativeView {...props} />
}
