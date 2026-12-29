import BluetoothSdk from '@mentra/engine/bluetooth-sdk';
import {File} from 'expo-file-system';
import {decode} from 'jpeg-js';

import {msg, type CheckResult} from './checks';
import {imageStats, jpegSize} from './image';

/** A photo darker or brighter than this, or flatter, means a covered, dead or overexposed camera. */
const BRIGHTNESS = {min: 15, max: 240};
const MIN_CONTRAST = 10;

/**
 * A full-size photo, saved on the glasses too so the gallery step syncs it. Its resolution comes from the JPEG, and
 * its brightness, contrast and sharpness from its thumbnail. Sharpness is shown, not judged, until Mentra Live 2
 * units give the threshold between a clean and a smudged lens.
 */
export async function takeTestPhoto(): Promise<CheckResult> {
  const photo = await BluetoothSdk.takePhoto({size: 'max', sound: true, save: true});
  const previews = [{uri: photo.fileUri, video: false}];
  const size = jpegSize(await new File(photo.fileUri).bytes());
  if (!size) return {pass: false, detail: msg("The photo isn't a readable JPEG"), previews};
  const megapixels = ((size.width * size.height) / 1e6).toFixed(1);
  if (!photo.thumbnail) return {pass: false, detail: msg('{mp} MP, no thumbnail to judge', {mp: megapixels}), previews};
  const image = decode(await new File(photo.thumbnail.fileUri).bytes(), {useTArray: true});
  const {mean, contrast, sharpness} = imageStats(image.data, image.width, image.height);
  const params = {mp: megapixels, brightness: Math.round(mean), contrast: Math.round(contrast), sharpness: Math.round(sharpness)};
  if (mean < BRIGHTNESS.min) return {pass: false, detail: msg('Too dark: brightness {brightness}', params), previews};
  if (mean > BRIGHTNESS.max) return {pass: false, detail: msg('Too bright: brightness {brightness}', params), previews};
  if (contrast < MIN_CONTRAST) return {pass: false, detail: msg('Flat image: contrast {contrast}', params), previews};
  return {pass: true, detail: msg('{mp} MP · sharpness {sharpness}', params), previews};
}
