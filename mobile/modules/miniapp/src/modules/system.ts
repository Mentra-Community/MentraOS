/**
 * @fileoverview SystemModule — OS-level utilities (share, open URL, clipboard, download, QR scan).
 *
 * These bridge to native phone capabilities via LocalMiniappRuntime.
 */

import { MiniappRequestType } from "../protocol"
import { MiniappSession } from "../session"

export interface ShareOptions {
  text?: string
  /**
   * An http(s) link, or the `file://` uri of one of this miniapp's blobs
   * (`session.blob`). The host refuses any other file or scheme.
   */
  url?: string
  title?: string
  /** Base64-encoded file data for file sharing. */
  base64?: string
  /** MIME type when sharing base64 data. */
  mimeType?: string
  /** File name when sharing base64 data: one name; path separators become `_`. */
  filename?: string
}

export interface ShareResult {
  success: boolean
  cancelled?: boolean
}

export interface DownloadOptions {
  /** An http: or https: URL to download from, OR base64 data. */
  url?: string
  base64?: string
  /** One file name; path separators become `_`. */
  filename?: string
  mimeType?: string
}

export interface DownloadResult {
  success: boolean
  cancelled?: boolean
}

/**
 * A kind of code the phone's scanner reads: QR and Aztec codes, Data Matrix, PDF417, and the 1D
 * barcodes (EAN, UPC, Code 39, 93 and 128, ITF-14, Codabar).
 */
export type CodeType =
  | "qr"
  | "aztec"
  | "datamatrix"
  | "pdf417"
  | "ean13"
  | "ean8"
  | "upc_a"
  | "upc_e"
  | "code39"
  | "code93"
  | "code128"
  | "itf14"
  | "codabar"

/** Every {@link CodeType}: what {@link SystemModule.scanCode} reads when it isn't given `types`. */
export const CODE_TYPES: readonly CodeType[] = [
  "qr",
  "aztec",
  "datamatrix",
  "pdf417",
  "ean13",
  "ean8",
  "upc_a",
  "upc_e",
  "code39",
  "code93",
  "code128",
  "itf14",
  "codabar",
]

export interface ScanCodeOptions {
  /** The kinds of code to read. Default: every one ({@link CODE_TYPES}). */
  types?: readonly CodeType[]
  /** Header title on the phone's scanner. */
  title?: string
  /** Hint shown over the camera viewfinder. */
  hint?: string
}

/** The first code the scanner read, its text and its kind, or `{cancelled: true}` when the person closed it. */
export type ScanCodeResult =
  | {data: string; type: CodeType; cancelled?: false}
  | {cancelled: true; data?: undefined; type?: undefined}

export class SystemModule {
  constructor(private readonly session: MiniappSession) {}

  /** Open the OS share sheet with the given content. */
  async share(options: ShareOptions): Promise<ShareResult> {
    const result = await this.session.sendRequest<ShareResult>(
      {type: MiniappRequestType.SHARE, ...options},
      {timeoutMs: 0},
    )
    return result ?? { success: false }
  }

  /** Open a URL in the system browser. Never opens local files or scripts (file:, content:, javascript:, data:). */
  openUrl(url: string): void {
    this.session.sendOneShot({
      type: MiniappRequestType.OPEN_URL,
      url,
    })
  }

  /** Copy text to the system clipboard. */
  async copyToClipboard(text: string): Promise<void> {
    await this.session.sendRequest<void>({
      type: MiniappRequestType.COPY_CLIPBOARD,
      text,
    })
  }

  /** Download a file. Opens the OS share sheet so user can choose save location. */
  async download(options: DownloadOptions): Promise<DownloadResult> {
    const result = await this.session.sendRequest<DownloadResult>(
      {type: MiniappRequestType.DOWNLOAD, ...options},
      {timeoutMs: 0},
    )
    return result ?? { success: false }
  }

  /**
   * Scan a QR code or a barcode with the phone's camera, which the Mentra App shows over the miniapp.
   * Does not unmount the miniapp (so live sessions survive the scan). Resolves with the first code
   * read, or `{cancelled: true}` if the person closes the scanner.
   */
  async scanCode(options: ScanCodeOptions = {}): Promise<ScanCodeResult> {
    const result = await this.session.sendRequest<ScanCodeResult>(
      {
        type: MiniappRequestType.SCAN_CODE,
        ...options,
        types: [...(options.types ?? CODE_TYPES)],
      },
      {timeoutMs: 0},
    )
    return result ?? {cancelled: true}
  }
}
