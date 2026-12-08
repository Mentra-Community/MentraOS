import {scanFromURLAsync} from "expo-camera"
import * as ImagePicker from "expo-image-picker"

import {translate} from "@/i18n"
import showAlert from "@/utils/AlertUtils"

export type QrFromPhotoResult = {data: string} | {cancelled: true} | {notFound: true}

/**
 * Let the user pick a photo or screenshot and read the QR code in it, so a QR
 * that is on this phone's screen can be used like one the camera scanned. The
 * system photo picker needs no photo-library permission.
 */
export async function pickQrFromPhoto(): Promise<QrFromPhotoResult> {
  const picked = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: false,
    quality: 1,
  })
  const uri = picked.canceled ? undefined : picked.assets[0]?.uri
  if (!uri) return {cancelled: true}
  try {
    const codes = await scanFromURLAsync(uri, ["qr"])
    const data = codes.find((code) => code.data)?.data
    return data ? {data} : {notFound: true}
  } catch (error) {
    console.warn("Reading a QR code from a photo failed:", error)
    return {notFound: true}
  }
}

/** Tell the user the picked photo had no readable QR code. */
export function showNoQrInPhotoAlert(onDismiss?: () => void): void {
  showAlert(translate("phoneCamera:noQrInPhotoTitle"), translate("phoneCamera:noQrInPhotoBody"), [
    {text: "OK", onPress: onDismiss},
  ])
}
