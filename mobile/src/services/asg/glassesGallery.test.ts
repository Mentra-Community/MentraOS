/* eslint-disable no-restricted-imports */
import * as RNFS from "@dr.pogodin/react-native-fs"

import {
  acknowledgeCapture,
  fetchFile,
  listCaptures,
  WIFI_ROUTE_WAIT_MS,
} from "../../../modules/engine/src/services/asg/glassesGallery"

jest.mock("@dr.pogodin/react-native-fs", () => ({
  unlink: jest.fn(() => Promise.resolve()),
  moveFile: jest.fn(() => Promise.resolve()),
}))

type FileListener = (file: {
  from: string
  name: string
  received: number
  size: number
  path?: string
  sha256?: string
}) => void
const mockTransport = {
  request: jest.fn(),
  routes: jest.fn(() => ({messages: ["bluetooth"], files: ["wifi"]})),
  fileListeners: new Set<FileListener>(),
  onFile: jest.fn((listener: FileListener) => {
    mockTransport.fileListeners.add(listener)
    return () => mockTransport.fileListeners.delete(listener)
  }),
}

jest.mock("@mentra/bluetooth-sdk/transport", () => ({glassesTransport: () => mockTransport}))

jest.mock("../../../modules/engine/src/utils/timers", () => ({
  BgTimer: {setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms)},
}))

const capture = (id: string) => ({
  capture_id: id,
  type: "photo",
  timestamp: 1,
  total_size: 10,
  files: [{name: `${id}/base.jpg`, size: 10, role: "primary"}],
})

describe("the glasses gallery over the transport", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  const send = (file: Parameters<FileListener>[0]) => mockTransport.fileListeners.forEach((listener) => listener(file))

  it("reads the gallery list as glasses messages, page by page", async () => {
    mockTransport.request
      .mockResolvedValueOnce({captures: [capture("IMG_2")], server_time: 5, next_cursor: "1:IMG_2"})
      .mockResolvedValueOnce({captures: [capture("IMG_1")], server_time: 6})

    const list = await listCaptures()

    expect(mockTransport.request.mock.calls).toEqual([
      ["asg", "gallery_list", {}],
      ["asg", "gallery_list", {cursor: "1:IMG_2"}],
    ])
    expect(list).toEqual({captures: [capture("IMG_2"), capture("IMG_1")], server_time: 6})
  })

  it("takes a gallery file the glasses send as a transport file, and acks its capture", async () => {
    const progress: number[] = []
    mockTransport.request.mockImplementationOnce(async () => {
      send({from: "asg", name: "gallery/IMG_1/base.jpg", received: 4, size: 10})
      send({from: "asg", name: "gallery/IMG_1/base.jpg", received: 10, size: 10, path: "/tmp/f1", sha256: "AB"})
      return {}
    })

    const sha = await fetchFile("IMG_1/base.jpg", 10, "/gallery/IMG_1/base.jpg", (received) => progress.push(received))

    expect(mockTransport.request).toHaveBeenCalledWith(
      "asg",
      "gallery_fetch",
      {name: "IMG_1/base.jpg"},
      expect.objectContaining({timeoutMs: expect.any(Number)}),
    )
    expect(progress).toEqual([4])
    expect(RNFS.moveFile).toHaveBeenCalledWith("/tmp/f1", "/gallery/IMG_1/base.jpg")
    expect(sha).toBe("ab")
    expect(RNFS.unlink).not.toHaveBeenCalledWith("/tmp/f1")

    mockTransport.request.mockResolvedValueOnce({capture_id: "IMG_1", already_trashed: false})
    await acknowledgeCapture("IMG_1", "ack-1")
    expect(mockTransport.request).toHaveBeenLastCalledWith("asg", "gallery_ack", {capture_id: "IMG_1", ack_id: "ack-1"})
  })

  it("asks for a file only once the transport's Wi-Fi socket is open", async () => {
    jest.useFakeTimers()
    try {
      mockTransport.routes.mockReturnValueOnce({messages: ["bluetooth"], files: ["bluetooth"]})
      mockTransport.request.mockImplementationOnce(async () => {
        send({from: "asg", name: "gallery/VID_1/base.mp4", received: 10, size: 10, path: "/tmp/f4", sha256: "AB"})
        return {}
      })

      const fetching = fetchFile("VID_1/base.mp4", 10, "/gallery/VID_1/base.mp4")
      expect(mockTransport.request).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(100)

      await expect(fetching).resolves.toBe("ab")
    } finally {
      jest.useRealTimers()
    }
  })

  it("asks over what is up when the Wi-Fi socket never opens", async () => {
    jest.useFakeTimers()
    try {
      mockTransport.routes.mockReturnValue({messages: ["bluetooth"], files: ["bluetooth"]})
      mockTransport.request.mockRejectedValueOnce(new Error("unreachable"))

      const failed = expect(fetchFile("VID_2/base.mp4", 10, "/gallery/VID_2/base.mp4")).rejects.toThrow("unreachable")
      await jest.advanceTimersByTimeAsync(WIFI_ROUTE_WAIT_MS - 100)
      expect(mockTransport.request).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(100)

      await failed
      expect(mockTransport.request).toHaveBeenCalled()
    } finally {
      mockTransport.routes.mockReturnValue({messages: ["bluetooth"], files: ["wifi"]})
      jest.useRealTimers()
    }
  })

  it("deletes a gallery file that arrives after its fetch was cancelled", async () => {
    mockTransport.request.mockImplementationOnce(() => new Promise(() => {}))
    const controller = new AbortController()

    const fetching = fetchFile("IMG_2/base.mp4", 10, "/gallery/IMG_2/base.mp4", undefined, controller.signal)
    await Promise.resolve()
    controller.abort()
    await expect(fetching).rejects.toThrow("Sync cancelled")

    send({from: "asg", name: "gallery/IMG_2/base.mp4", received: 10, size: 10, path: "/tmp/f2", sha256: "CD"})

    expect(RNFS.unlink).toHaveBeenCalledWith("/tmp/f2")
    expect(RNFS.moveFile).not.toHaveBeenCalled()
    expect(mockTransport.fileListeners.size).toBe(1)
  })

  it("deletes a gallery file that arrived when the glasses then failed the fetch", async () => {
    mockTransport.request.mockImplementationOnce(async () => {
      send({from: "asg", name: "gallery/IMG_3/base.jpg", received: 10, size: 10, path: "/tmp/f3", sha256: "EF"})
      throw new Error("file_failed")
    })

    await expect(fetchFile("IMG_3/base.jpg", 10, "/gallery/IMG_3/base.jpg")).rejects.toThrow("file_failed")

    expect(RNFS.unlink).toHaveBeenCalledWith("/tmp/f3")
    expect(RNFS.moveFile).not.toHaveBeenCalled()
  })
})
