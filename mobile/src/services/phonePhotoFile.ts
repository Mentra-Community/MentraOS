import {File} from "expo-file-system"
import * as ImageManipulator from "expo-image-manipulator"

/** A photo from the phone's camera as a miniapp gets it: an upright JPEG in the app's cache folder. */
export interface PhonePhotoFile {
  fileUri: string
  width: number
  height: number
  size: number
}

/**
 * Turn the camera's picture into the miniapp's photo: drawn upright, its long side at most
 * `maxLongSide` (the picture's own size without it), saved as a JPEG. The camera's file is deleted.
 */
export async function preparePhonePhoto(
  picture: {uri: string; width: number; height: number},
  maxLongSide?: number,
): Promise<PhonePhotoFile> {
  const context = ImageManipulator.ImageManipulator.manipulate(picture.uri)
  if (maxLongSide && Math.max(picture.width, picture.height) > maxLongSide) {
    context.resize(picture.width >= picture.height ? {width: maxLongSide} : {height: maxLongSide})
  }
  const image = await context.renderAsync()
  const saved = await image.saveAsync({format: ImageManipulator.SaveFormat.JPEG, compress: 0.9})
  try {
    new File(picture.uri).delete()
  } catch (err) {
    console.warn("phonePhotoFile: could not delete the camera's picture", err)
  }
  return {fileUri: saved.uri, width: saved.width, height: saved.height, size: new File(saved.uri).size ?? 0}
}
