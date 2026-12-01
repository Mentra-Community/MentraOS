import {engine, type RunningUpdateFailure} from "@mentra/engine"
import Toast from "react-native-toast-message"

import {translate} from "@/i18n"

/** An accepted update failed and the miniapp is back on its installed version: a toast, as the spec words it. */
export function presentRunningUpdateFailure(failure: RunningUpdateFailure): void {
  Toast.show({
    type: "error",
    text1: translate("fleet:updateFailed", {name: failure.displayName, version: failure.installedVersion}),
  })
}

/** The Mentra App says when an update the person chose on a running miniapp failed. Returns an unsubscribe. */
export function installRunningUpdateFailureToast(): () => void {
  return engine.miniapps.onUpdateFailed(presentRunningUpdateFailure)
}
