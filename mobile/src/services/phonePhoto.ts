import type {PhonePhotoOptions, PhonePhotoResult} from "@mentra/engine"
import * as ImagePicker from "expo-image-picker"
import {AppState, Linking, Platform} from "react-native"

import {translate} from "@/i18n"
import {preparePhonePhoto} from "@/services/phonePhotoFile"
import showAlert from "@/utils/AlertUtils"

/** How long after the Mentra App is back that the launch's own answer is waited for before the pending result is read. */
const RESULT_GRACE_MS = 1500
/**
 * How long after the Mentra App is back that a launch with no answer and no pending result is taken as cancelled:
 * Android keeps only a photo's result for `getPendingResultAsync`, so a camera closed without one leaves nothing.
 */
const CANCEL_GRACE_MS = 5000

/**
 * Host seam for a miniapp's photo from the phone's camera: the phone's own camera app, full screen, its shutter and
 * its own confirmation. Resolves with the photo, made into the miniapp's file, or `{cancelled: true}`.
 */
export async function takePhonePhoto(options: PhonePhotoOptions): Promise<PhonePhotoResult> {
  if (!(await cameraAllowed())) {
    throw Object.assign(new Error("The phone's camera isn't allowed for the Mentra App."), {code: "PERMISSION_DENIED"})
  }
  const result = await cameraResult()
  if (result.canceled || !result.assets?.[0]) return {cancelled: true}
  const picture = result.assets[0]
  return preparePhonePhoto({uri: picture.uri, width: picture.width, height: picture.height}, options.maxLongSide)
}

/** The OS camera permission, asked for once; refused for good, the person is offered Settings. */
async function cameraAllowed(): Promise<boolean> {
  const current = await ImagePicker.getCameraPermissionsAsync()
  if (current.granted) return true
  if (current.canAskAgain) return (await ImagePicker.requestCameraPermissionsAsync()).granted
  showAlert(translate("phoneCamera:permissionTitle"), translate("phoneCamera:permissionBody"), [
    {text: translate("common:cancel"), style: "cancel"},
    {text: translate("phoneCamera:openSettings"), onPress: () => void Linking.openSettings().catch(() => undefined)},
  ])
  return false
}

/**
 * The camera app's result. Android may destroy the Mentra App's activity while the camera app is open, and then the
 * launch never answers: a photo's result waits in `getPendingResultAsync`, read once the Mentra App is back. A camera
 * closed without a photo leaves no pending result, so a launch that is still silent a few seconds after the Mentra App
 * is back is cancelled.
 */
export function cameraResult(): Promise<ImagePicker.ImagePickerResult> {
  const launched = ImagePicker.launchCameraAsync({mediaTypes: ["images"], quality: 1, exif: false})
  if (Platform.OS !== "android") return launched
  return new Promise((resolve, reject) => {
    let done = false
    let away = false
    const finish = (settle: () => void) => {
      if (done) return
      done = true
      subscription.remove()
      settle()
    }
    launched.then(
      (result) => finish(() => resolve(result)),
      (error) => finish(() => reject(error)),
    )
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") {
        away = true
        return
      }
      if (!away) return
      setTimeout(async () => {
        if (done) return
        const pending = await ImagePicker.getPendingResultAsync().catch(() => null)
        if (done) return
        if (pending && "code" in pending) {
          finish(() => reject(Object.assign(new Error(pending.message), {code: "PHONE_CAMERA_FAILED"})))
        } else if (pending) {
          console.info("phonePhoto: the camera's result came back after Android restarted the activity")
          finish(() => resolve(pending))
        } else {
          // Nothing pending: the launch answers as usual, or it was lost with the activity and the camera was closed.
          setTimeout(() => {
            if (done) return
            console.info("phonePhoto: the camera closed with no answer after Android restarted the activity: cancelled")
            finish(() => resolve({canceled: true, assets: null}))
          }, CANCEL_GRACE_MS - RESULT_GRACE_MS)
        }
      }, RESULT_GRACE_MS)
    })
  })
}
