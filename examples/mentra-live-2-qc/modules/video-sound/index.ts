import {requireNativeModule} from 'expo';

type VideoSoundModule = {
  /** The video's sound track decoded to PCM, every channel interleaved, -1 to 1; null when it has no sound track. */
  decodeAudio(uri: string): Promise<number[] | null>;
};

/** Loaded when first used: QC builds for Android only. */
export const decodeAudio = (uri: string) => requireNativeModule<VideoSoundModule>('VideoSound').decodeAudio(uri);
