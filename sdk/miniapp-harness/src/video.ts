/**
 * The scenarios' video: each screen's recording (Playwright's WebM), joined in order into one MP4 that any browser plays.
 */
import {rmSync, writeFileSync} from "node:fs"
import {dirname, join} from "node:path"

/**
 * The joined video's frame, the large phone's, which every recording is scaled into: recordings are at their phone's
 * size, and the phones differ in shape (H.264 also wants even sides).
 */
export const VIDEO_FRAME = {width: 430, height: 932}

/** ffmpeg, where Homebrew puts it too: a lab machine's `PATH` may not have it. */
export const findFfmpeg = (): string | null =>
  Bun.which("ffmpeg", {PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin`})

/**
 * The ffmpeg command that joins `list` (an ffmpeg concat list) into `file`. Playwright records VP8, which MP4 doesn't
 * carry, so the join encodes once, to H.264: on the Mac's own encoder there, else x264.
 */
export function joinCommand(ffmpeg: string, list: string, file: string, platform = process.platform): string[] {
  const {width, height} = VIDEO_FRAME
  const encoder =
    platform === "darwin"
      ? ["-c:v", "h264_videotoolbox", "-b:v", "2M"]
      : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "26"]
  return [
    ffmpeg,
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    list,
    "-vf",
    `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1,fps=25`,
    ...encoder,
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    "-an",
    "-y",
    file,
  ]
}

/**
 * Joins `clips`, in order, into `file`. Returns why there is no video when there can't be one: no clips, no ffmpeg, or
 * ffmpeg failed.
 */
export async function joinClips(clips: string[], file: string, ffmpeg = findFfmpeg()): Promise<string | undefined> {
  if (!clips.length) return "no scenario opened the screen"
  if (!ffmpeg) return "ffmpeg isn't installed on this computer: brew install ffmpeg"
  const list = join(dirname(file), "clips.txt")
  writeFileSync(list, clips.map((clip) => `file '${clip.replace(/'/g, "'\\''")}'\n`).join(""))
  const child = Bun.spawn(joinCommand(ffmpeg, list, file), {stdin: "ignore", stdout: "ignore", stderr: "pipe"})
  const [errors, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  if (code !== 0) {
    rmSync(file, {force: true})
    return `ffmpeg exited with ${code}: ${errors.trim().split("\n").slice(-3).join(" ")}`
  }
  rmSync(list, {force: true})
  return undefined
}
