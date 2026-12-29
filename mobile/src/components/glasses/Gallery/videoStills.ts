import {useEffect, useState} from "react"

/**
 * Stills for the photo wall's video tiles. The thumbnail the glasses send with a video is small and soft at the
 * size of a tile, so once the video's own file is on the phone a frame is taken from it at tile size. The frames
 * are held in memory only, a few dozen at most, and made one at a time so that scrolling never has several videos
 * open at once. Wherever a frame cannot be made the tile keeps the thumbnail.
 */

/** A frame as the video module hands it over: a native image the image view can draw directly. */
export type VideoStill = {width: number; height: number}

/** The longer side of a tile on a large phone, in pixels. */
const STILL_MAX_SIDE = 720
const MAX_STILLS = 24

const stills = new Map<string, VideoStill>()
const waiting = new Map<string, Promise<VideoStill | null>>()
let queue: Promise<unknown> = Promise.resolve()

async function makeStill(uri: string): Promise<VideoStill | null> {
  // The video module is native: where it is missing (a test, the web) there is no frame to take.
  let player: {generateThumbnailsAsync: (...args: unknown[]) => Promise<VideoStill[]>; release: () => void} | null =
    null
  try {
    const {createVideoPlayer} = require("expo-video")
    player = createVideoPlayer(uri)
    const [still] = await player!.generateThumbnailsAsync(0, {maxWidth: STILL_MAX_SIDE, maxHeight: STILL_MAX_SIDE})
    return still ?? null
  } catch {
    return null
  } finally {
    try {
      player?.release()
    } catch {
      // Already released with its source.
    }
  }
}

function stillFor(key: string, uri: string): Promise<VideoStill | null> {
  const pending = waiting.get(key)
  if (pending) return pending
  const next = queue.then(() => makeStill(uri))
  queue = next
  const result = next.then((still) => {
    waiting.delete(key)
    if (still) {
      stills.set(key, still)
      // The oldest goes first: a Map keeps its entries in the order they were added.
      if (stills.size > MAX_STILLS) stills.delete(stills.keys().next().value as string)
    }
    return still
  })
  waiting.set(key, result)
  return result
}

/** The tile-sized frame of a video whose file is at `uri`, once there is one; null until then, and for no uri. */
export function useVideoStill(key: string, uri: string | null): VideoStill | null {
  const [still, setStill] = useState<VideoStill | null>(() => (uri ? (stills.get(key) ?? null) : null))
  useEffect(() => {
    // A recycled cell shows another video: start from what is already known for it.
    const known = uri ? (stills.get(key) ?? null) : null
    setStill(known)
    if (!uri || known) return
    let current = true
    stillFor(key, uri).then((made) => {
      if (current && made) setStill(made)
    })
    return () => {
      current = false
    }
  }, [key, uri])
  return still
}
