import {requireNativeModule} from 'expo';

type MediaVolumeModule = {setMax(): number; set(volume: number): void};
const native = () => requireNativeModule<MediaVolumeModule>('MediaVolume');

/** Runs `use` with the phone's media volume at its maximum, then puts it back. Loaded when first used: QC builds for Android only. */
export async function atMaxMediaVolume<T>(use: () => Promise<T>): Promise<T> {
  const before = native().setMax();
  try {
    return await use();
  } finally {
    native().set(before);
  }
}
