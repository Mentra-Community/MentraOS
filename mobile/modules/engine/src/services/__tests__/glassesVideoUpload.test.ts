/// <reference types="bun-types" />

import {beforeEach, describe, expect, mock, test} from "bun:test"
import type {GlassesEvent, IncomingFile} from "@mentra/bluetooth-sdk/transport"

let receive: (file: IncomingFile) => void
let status: (event: GlassesEvent) => void
const closeFast = mock(async () => {})
const send = mock(async (_node: string, _type: string, _body: object) => {})
const off = mock(() => {})
const openFast = mock(async () => {})
const deleteAsync = mock(async (_uri: string, _options: object) => {})
let hangs = false
let answer = 200
const calls: Array<{url: string; uri: string; options: Record<string, unknown>}> = []
const createUploadTask = mock((url: string, uri: string, options: Record<string, unknown>) => {
  calls.push({url, uri, options})
  return {
    uploadAsync: () => (hangs ? new Promise(() => {}) : Promise.resolve({status: answer})),
    cancelAsync: async () => {},
  }
})
mock.module("@mentra/bluetooth-sdk/glasses-wifi", () => ({
  createLink: () => ({openFast, closeFast}),
  backgroundDelay: (ms: number) => Bun.sleep(ms),
}))
mock.module("@mentra/bluetooth-sdk/transport", () => ({
  glassesTransport: () => ({
    send,
    onFile: (callback: typeof receive) => {
      receive = callback
    },
    on: (callback: typeof status) => {
      status = callback
      return off
    },
  }),
}))
mock.module("expo-file-system/legacy", () => ({createUploadTask, deleteAsync, FileSystemUploadType: {MULTIPART: 1}}))
const startVideoRecording = mock(async () => ({status: "recording_started"}))
const stopVideoRecording = mock(async (_id: string, ..._args: unknown[]) => ({status: "recording_stopped"}))
mock.module("@mentra/bluetooth-sdk/internal", () => ({default: {startVideoRecording, stopVideoRecording}}))
mock.module("../../stores/glasses", () => ({useGlassesStore: {getState: () => ({connection: {state: "connected"}})}}))
mock.module("../GlassesReadiness", () => ({isGlassesConnected: () => true}))

const {expectRecording, uploadGlassesRecording} = await import("../glassesVideoUpload")
const {PhoneVideoCoordinator} = await import("../PhoneVideoCoordinator")
const path = "/cache/glasses-rec.mp4"
const uri = `file://${path}`
const uploadUrl = "https://x.test/v"
const file = (id: string) => ({name: `recording/${id}`, path, size: 42, received: 42, sha256: "a".repeat(64)})

beforeEach(() => {
  hangs = false
  answer = 200
  calls.length = 0
  for (const fn of [deleteAsync, stopVideoRecording, openFast, closeFast, off, send]) fn.mockClear()
})

describe("stopVideoRecording({uploadUrl})", () => {
  test("accepts a file before the stop acknowledgement and keeps upload credentials on the phone", async () => {
    const coordinator = new PhoneVideoCoordinator()
    const {recordingId} = await coordinator.startRecording("app", {})
    stopVideoRecording.mockImplementationOnce(async (id) => {
      receive(file(id))
      return {status: "recording_stopped"}
    })
    await coordinator.stopRecording("app", recordingId, {uploadUrl, uploadAuthToken: "t"})
    expect(stopVideoRecording).toHaveBeenCalledWith(recordingId, undefined, undefined, true)
    expect(send).toHaveBeenCalledWith("asg", "video_recording_status", {
      requestId: recordingId,
      status: "upload_complete",
      success: true,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      url: uploadUrl,
      uri,
      options: {
        httpMethod: "POST",
        fieldName: "video",
        headers: {Authorization: "Bearer t"},
        parameters: {requestId: recordingId, type: "video_upload", success: "true"},
      },
    })
    expect(deleteAsync).toHaveBeenCalledWith(uri, {idempotent: true})
    expect(closeFast).toHaveBeenCalledTimes(1)
    expect(off).toHaveBeenCalledTimes(1)
  })

  test("a button recording cannot stop an unrelated miniapp recording", async () => {
    const coordinator = new PhoneVideoCoordinator()
    const {recordingId} = await coordinator.startRecording("app", {})
    await expect(coordinator.stopRecording("app", "button-1")).rejects.toMatchObject({code: "RECORDING_NOT_OWNED"})
    expect(coordinator.getDiagnosticSnapshot().recordingOwners).toEqual(["app"])
    expect(stopVideoRecording).not.toHaveBeenCalled()
    await coordinator.stopRecording("app", recordingId)
    expect(coordinator.getDiagnosticSnapshot().activeRecordingCount).toBe(0)
  })

  test("a matching discard ends the receiver without waiting for or uploading a file", async () => {
    const coordinator = new PhoneVideoCoordinator()
    const {recordingId} = await coordinator.startRecording("app", {})
    stopVideoRecording.mockImplementationOnce(async () => ({status: "recording_stopped", data: {discarded: true}}))
    await expect(coordinator.stopRecording("app", recordingId, {uploadUrl})).rejects.toThrow("discarded")
    expect(coordinator.getDiagnosticSnapshot().activeRecordingCount).toBe(0)
    expect(calls).toHaveLength(0)
    expect(closeFast).toHaveBeenCalledTimes(1)
    expect(off).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
  })

  test("local stops don't request a file or open a link", async () => {
    const coordinator = new PhoneVideoCoordinator()
    const {recordingId} = await coordinator.startRecording("app", {})
    await coordinator.stopRecording("app", recordingId)
    expect(stopVideoRecording).toHaveBeenCalledWith(recordingId)
    expect(openFast).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  test("unrelated gallery and progress events cannot complete a stop, and Wi-Fi is optional", async () => {
    openFast.mockRejectedValueOnce(new Error("Wi-Fi disabled"))
    const receiver = expectRecording("r")
    receive({...file("r"), name: "gallery/r"})
    receive({...file("r"), path: undefined, received: 20})
    receive(file("r"))
    expect(await receiver.take()).toBe(uri)
    receiver.close()
    expect(deleteAsync).not.toHaveBeenCalled()
  })

  test("a failed stop removes its early file and can be retried", async () => {
    const coordinator = new PhoneVideoCoordinator()
    const {recordingId} = await coordinator.startRecording("app", {})
    stopVideoRecording.mockImplementationOnce(async (id) => {
      receive(file(id))
      throw new Error("send failed")
    })
    await expect(coordinator.stopRecording("app", recordingId, {uploadUrl})).rejects.toThrow("send failed")
    expect(deleteAsync).toHaveBeenCalledTimes(1)
    await coordinator.stopRecording("app", recordingId)
    expect(calls).toHaveLength(0)
  })

  test("a transfer error fails the matching receiver", async () => {
    const receiver = expectRecording("r")
    status({from: "asg", type: "video_recording_status", body: {requestId: "r", success: false, details: "lost"}})
    await expect(receiver.take()).rejects.toThrow("lost")
    receiver.close()
  })

  test("a stalled transfer fails and its late file is removed", async () => {
    const receiver = expectRecording("late", 20)
    await expect(receiver.take()).rejects.toThrow("transfer stalled")
    receiver.close()
    receive(file("late"))
    expect(deleteAsync).toHaveBeenCalledTimes(1)
  })

  test("an upload where nothing moves fails even if cancellation never resolves the upload", async () => {
    hangs = true
    await expect(uploadGlassesRecording("rec-2", uri, uploadUrl, undefined, 20)).rejects.toThrow("the upload stalled")
    expect(deleteAsync).toHaveBeenCalledTimes(1)
  })

  test("server failure removes the file and rejects the upload", async () => {
    answer = 403
    await expect(uploadGlassesRecording("rec-3", uri, uploadUrl)).rejects.toThrow("403")
    expect(send).toHaveBeenCalledWith("asg", "video_recording_status", {
      requestId: "rec-3",
      status: "upload_complete",
      success: false,
    })
    expect(deleteAsync).toHaveBeenCalledTimes(1)
  })
})
