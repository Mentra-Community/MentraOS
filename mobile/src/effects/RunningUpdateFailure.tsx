import {useEffect} from "react"

import {installRunningUpdateFailureToast} from "@/services/miniapps/runningUpdateFailureToast"

/** Says when an update the person chose on a running miniapp failed. */
export function RunningUpdateFailure() {
  useEffect(() => installRunningUpdateFailureToast(), [])
  return null
}
