/**
 * A screen's frames as it plays, for a video: Chrome's screencast of the page, written as JPEGs one after the other
 * (MJPEG) to a file or a pipe, ten a second. A lab run's recorder reads them from a pipe and streams them live
 * (testing/agent/video.ts).
 */
import {closeSync, constants, openSync, write} from "node:fs"

import type {Page} from "playwright-core"

const FRAME_MS = 100

export class FrameStream {
  private readonly ticker: ReturnType<typeof setInterval>
  /** The watched page's latest frame, until it stops. */
  private latest?: Buffer
  /** The frame being written: one at a time, so a slow reader skips frames rather than queues them. */
  private writing?: Promise<void>
  private failed = false

  /**
   * A stream to `path`, or none when it's a pipe nothing reads, like a recorder that didn't start. It opens without
   * waiting: a pipe's open would otherwise wait for a reader, forever.
   */
  static open(path: string): FrameStream | undefined {
    try {
      return new FrameStream(
        openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NONBLOCK),
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENXIO") throw error
      console.log(`No video: nothing reads ${path}`)
      return undefined
    }
  }

  // Its own descriptor rather than an fs.WriteStream: on CI's Linux runner, Bun's closed a descriptor that wasn't its
  // own, Playwright's pipe to Chrome, which hung the scenario it watched.
  private constructor(private readonly fd: number) {
    // Each frame at its time: the screencast only sends a frame when the page changes.
    this.ticker = setInterval(() => {
      if (this.latest && !this.failed && !this.writing) this.writing = this.write(this.latest)
    }, FRAME_MS)
  }

  private async write(frame: Buffer): Promise<void> {
    try {
      for (let at = 0; at < frame.length;) {
        try {
          at += await new Promise<number>((resolve, reject) =>
            write(this.fd, frame, at, frame.length - at, null, (error, written) =>
              error ? reject(error) : resolve(written),
            ),
          )
        } catch (error) {
          // A full pipe: the rest of the frame once the reader has taken some.
          if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
    } catch (error) {
      // A reader that went away ends the stream, never the scenarios.
      console.log(`The screen's frames stopped: ${(error as Error).message}`)
      this.failed = true
    } finally {
      this.writing = undefined
    }
  }

  /** Streams `page` until the returned stop: one page at a time. */
  async watch(page: Page): Promise<() => Promise<void>> {
    const cdp = await page.context().newCDPSession(page)
    cdp.on("Page.screencastFrame", ({data, sessionId}) => {
      this.latest = Buffer.from(data, "base64")
      void cdp.send("Page.screencastFrameAck", {sessionId}).catch(() => undefined)
    })
    const {width, height} = page.viewportSize() ?? {width: 430, height: 932}
    await cdp.send("Page.startScreencast", {format: "jpeg", quality: 80, maxWidth: width, maxHeight: height})
    return async () => {
      this.latest = undefined
      await cdp.send("Page.stopScreencast").catch(() => undefined)
      await cdp.detach().catch(() => undefined)
    }
  }

  /** Stops writing, and closes the file or pipe: this stream's own descriptor, once. */
  async end(): Promise<void> {
    clearInterval(this.ticker)
    await this.writing
    closeSync(this.fd)
  }
}
