import {requireNativeModule} from 'expo';

type MediaVolumeModule = {setFraction(fraction: number): number; set(volume: number): void};
const native = () => requireNativeModule<MediaVolumeModule>('MediaVolume');

/** Runs `use` with the phone's media volume at its maximum, then puts it back. Loaded when first used: QC builds for Android only. */
export async function atMaxMediaVolume<T>(use: () => Promise<T>): Promise<T> {
  const before = native().setFraction(1);
  try {
    return await use();
  } finally {
    native().set(before);
  }
}

/** The operator wears the glasses. Keep listening below the automatic bench test level. */
export function setListeningVolume(): () => void {
  const before = native().setFraction(0.75);
  return () => native().set(before);
}
