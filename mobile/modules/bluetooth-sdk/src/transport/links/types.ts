// eslint-disable-next-line no-restricted-imports
import type {Endpoint} from "../transport"

/** The links under the transport, as `routes` names them. */
export type Link = "bluetooth" | "wifi" | "bes-update"

/** A file the phone sends to the glasses. */
export type OutgoingFile = {
  path: string
  name: string
  size: number
  sha256: string
  /** Too big for Bluetooth, such as an Android system image: only Wi-Fi carries it. */
  needsFastLink?: boolean
}

/** A file from the glasses, where the link stored it on the phone. */
export type IncomingFile = {endpoint: Endpoint; name: string; uri: string; size: number}

/** A link's way to carry files to an endpoint. */
export interface FileLink {
  readonly name: Link
  up(): boolean
  onChange(listener: (up: boolean) => void): () => void
  /** Whether it can carry `file` at all, up or not. */
  carries(file: OutgoingFile): boolean
  /** Sends the whole file; resolves once the receiver has it all. */
  send(endpoint: Endpoint, file: OutgoingFile, onProgress?: (sent: number, total: number) => void): Promise<void>
}

/** Each endpoint's file links, in the order the transport prefers them. */
export type Routes = {
  files: Record<Endpoint, FileLink[]>
  /** Files the glasses send, whichever link carried them. */
  onIncomingFile?: (listener: (file: IncomingFile) => void) => () => void
}
