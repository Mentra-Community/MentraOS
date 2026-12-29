import {backgroundDelay, createLink} from "@mentra/bluetooth-sdk/glasses-wifi"
import {glassesTransport, type IncomingFile} from "@mentra/bluetooth-sdk/transport"
import {createUploadTask, deleteAsync, FileSystemUploadType} from "expo-file-system/legacy"

const STALL_MS = 30_000
const PREFIX = "recording/"

// Keep one listener alive for late arrivals. Even after a stop fails or times out,
// the app owns every completed file the transport delivers in this namespace.
const receivers = new Map<string, (file: IncomingFile) => void>()
let listening = false

function removeFile(uri: string): Promise<void> {
  return deleteAsync(uri, {idempotent: true}).catch(() => {})
}

function listen(): void {
  if (listening) return
  glassesTransport().onFile((file) => {
    if (!file.name.startsWith(PREFIX)) return
    const receive = receivers.get(file.name)
    if (receive) receive(file)
    else if (file.path) void removeFile(`file://${file.path}`)
  })
  listening = true
}

// A transfer can take minutes. Only time out silence, with one native timer at a time even
// when file progress is reported for every chunk.
function watchProgress(ms: number, stalled: () => void) {
  let deadline = Date.now() + ms
  const check = () => {
    if (!deadline) return
    const remaining = deadline - Date.now()
    if (remaining > 0) void backgroundDelay(remaining).then(check)
    else stalled()
  }
  check()
  return {
    progress: () => {
      if (deadline) deadline = Date.now() + ms
    },
    stop: () => {
      deadline = 0
    },
  }
}

/** Arm before sending stop: the file and the stop status may arrive in either order. */
export function expectRecording(recordingId: string, stallMs = STALL_MS) {
  const name = PREFIX + recordingId
  if (receivers.has(name)) throw new Error("Already receiving this recording")
  listen()
  const link = createLink("recording")
  // Don't delay the stop or require Wi-Fi. The transport chooses the best available link.
  void link.openFast().catch(() => {})
  let uri: string | undefined
  let finish!: (outcome: string | Error) => void
  const result = new Promise<string | Error>((resolve) => {
    finish = resolve
  })
  const clock = watchProgress(stallMs, () => {
    receivers.delete(name)
    finish(new Error("Recording transfer stalled"))
  })
  const receive = (file: IncomingFile) => {
    if (!file.path) {
      clock.progress()
      return
    }
    clock.stop()
    receivers.delete(name)
    uri = `file://${file.path}`
    finish(uri)
  }
  receivers.set(name, receive)
  const off = glassesTransport().on(({from, type, body}) => {
    if (
      from === "asg" &&
      type === "video_recording_status" &&
      body.requestId === recordingId &&
      body.success === false
    ) {
      finish(new Error(String(body.details || body.status || "Recording transfer failed")))
    }
  })
  return {
    async take() {
      const outcome = await result
      if (outcome instanceof Error) throw outcome
      uri = undefined // The upload owns the file now.
      return outcome
    },
    close() {
      clock.stop()
      off()
      if (receivers.get(name) === receive) receivers.delete(name)
      if (uri) void removeFile(uri)
      void link.closeFast().catch(() => {})
    },
  }
}

/** Upload the checked transport file from disk, retaining the miniapp's multipart contract. */
export async function uploadGlassesRecording(
  recordingId: string,
  uri: string,
  uploadUrl: string,
  uploadAuthToken?: string,
  stallMs = STALL_MS,
): Promise<void> {
  let clock: ReturnType<typeof watchProgress> | undefined
  let success = false
  try {
    const task = createUploadTask(
      uploadUrl,
      uri,
      {
        httpMethod: "POST",
        uploadType: FileSystemUploadType.MULTIPART,
        fieldName: "video",
        mimeType: "video/mp4",
        parameters: {requestId: recordingId, type: "video_upload", success: "true"},
        headers: uploadAuthToken ? {Authorization: `Bearer ${uploadAuthToken}`} : {},
      },
      () => clock?.progress(),
    )
    const timeout = new Promise<never>((_, reject) => {
      clock = watchProgress(stallMs, () => {
        void task.cancelAsync().catch(() => {})
        reject(new Error("the upload stalled"))
      })
    })
    const answer = await Promise.race([task.uploadAsync(), timeout])
    if (!answer) throw new Error("the upload stalled or was cancelled")
    if (answer.status < 200 || answer.status >= 300) throw new Error(`the upload answered ${answer.status}`)
    success = true
  } finally {
    clock?.stop()
    // Only the server's success permits the glasses to discard an unsaved recording.
    // A lost receipt leaves the clip recoverable. The upload itself must never be repeated.
    await glassesTransport()
      .send("asg", "video_recording_status", {requestId: recordingId, status: "upload_complete", success})
      .catch(() => console.warn("[video] Could not confirm the upload to the glasses"))
    await removeFile(uri)
  }
}
