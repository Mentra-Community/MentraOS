import {
  orderCapturesForTransfer,
  orderFilesForTransfer,
  orderForGallery,
  runCaptureTransfers,
  type TransferableCapture,
} from "../gallerySyncTransferOrder"

// Capture time order (oldest first): A, B, C, D, E. Sizes deliberately unrelated to time.
const captures: TransferableCapture[] = [
  {capture_id: "A_video_long", timestamp: 1_000, total_size: 48_000_000},
  {capture_id: "B_photo", timestamp: 2_000, total_size: 900_000},
  {capture_id: "C_video_short", timestamp: 3_000, total_size: 6_000_000},
  {capture_id: "D_photo_small", timestamp: 4_000, total_size: 400_000},
  {capture_id: "E_photo_same_size_as_B", timestamp: 1_500, total_size: 900_000},
]

describe("orderCapturesForTransfer", () => {
  it("transfers smallest first, largest last", () => {
    const order = orderCapturesForTransfer(captures)
    expect(order.map((c) => c.capture_id)).toEqual([
      "D_photo_small",
      "E_photo_same_size_as_B", // same size as B, captured earlier
      "B_photo",
      "C_video_short",
      "A_video_long",
    ])
    const sizes = order.map((c) => c.total_size)
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b))
  })

  it("breaks size ties by capture time, then id, and does not mutate the input", () => {
    const tied = [
      {capture_id: "z", timestamp: 5, total_size: 10},
      {capture_id: "y", timestamp: 5, total_size: 10},
      {capture_id: "x", timestamp: 1, total_size: 10},
    ]
    const before = tied.map((c) => c.capture_id)
    expect(orderCapturesForTransfer(tied).map((c) => c.capture_id)).toEqual(["x", "y", "z"])
    expect(tied.map((c) => c.capture_id)).toEqual(before)
  })

  it("puts captures with an unknown size last", () => {
    const order = orderCapturesForTransfer([
      {capture_id: "unknown", timestamp: 1, total_size: NaN},
      {capture_id: "big", timestamp: 2, total_size: 5_000_000},
    ])
    expect(order.map((c) => c.capture_id)).toEqual(["big", "unknown"])
  })

  it("leaves the gallery order by capture time whatever the transfer order", () => {
    const arrived = orderCapturesForTransfer(captures).map((c) => ({name: c.capture_id, modified: c.timestamp}))
    expect(orderForGallery(arrived).map((c) => c.name)).toEqual([
      "D_photo_small",
      "C_video_short",
      "B_photo",
      "E_photo_same_size_as_B",
      "A_video_long",
    ])
  })
})

describe("orderFilesForTransfer (old firmware)", () => {
  it("orders flat files by size, then modified time", () => {
    const order = orderFilesForTransfer([
      {name: "v.mp4", size: 3_000_000, modified: 1},
      {name: "v.imu.json", size: 2_000, modified: 1},
      {name: "p.jpg", size: 500_000, modified: "2"},
      {name: "q.jpg", size: 500_000, modified: "1"},
    ])
    expect(order.map((f) => f.name)).toEqual(["v.imu.json", "q.jpg", "p.jpg", "v.mp4"])
  })
})

describe("runCaptureTransfers: each item saved as it lands", () => {
  /** An in-memory phone: files on disk and the gallery index. */
  function makePhone() {
    const disk = new Map<string, number>()
    const index = new Map<string, {name: string; modified: number}>()
    const events: string[] = []
    return {disk, index, events}
  }

  it("keeps the first two of five on disk and listed when the sync is interrupted during the third", async () => {
    const phone = makePhone()
    const order = orderCapturesForTransfer(captures)
    let aborted = false
    const after = jest.fn()
    const onFailure = jest.fn()

    const run = runCaptureTransfers(order, {
      isAborted: () => aborted,
      before: async (c) => {
        phone.events.push(`start ${c.capture_id}`)
        return true
      },
      download: async (c, i) => {
        if (i === 2) {
          // The link drops while the third item is in flight.
          aborted = true
          throw new Error("Sync cancelled")
        }
        phone.disk.set(c.capture_id, c.total_size)
        phone.events.push(`on disk ${c.capture_id}`)
        return {path: `/gallery/${c.capture_id}`}
      },
      persist: async (c) => {
        // Listed before the next transfer starts.
        expect(phone.disk.has(c.capture_id)).toBe(true)
        phone.index.set(c.capture_id, {name: c.capture_id, modified: c.timestamp})
        phone.events.push(`listed ${c.capture_id}`)
      },
      after,
      onFailure,
    })

    await expect(run).resolves.toBe("aborted")

    expect([...phone.disk.keys()]).toEqual(["D_photo_small", "E_photo_same_size_as_B"])
    expect(orderForGallery([...phone.index.values()]).map((f) => f.name)).toEqual([
      "D_photo_small",
      "E_photo_same_size_as_B",
    ])
    expect(phone.events).toEqual([
      "start D_photo_small",
      "on disk D_photo_small",
      "listed D_photo_small",
      "start E_photo_same_size_as_B",
      "on disk E_photo_same_size_as_B",
      "listed E_photo_same_size_as_B",
      "start B_photo",
    ])
    expect(after).toHaveBeenCalledTimes(2)
    expect(onFailure).not.toHaveBeenCalled()
  })

  it("lists an item whose bytes completed even if the sync is cancelled right after", async () => {
    const phone = makePhone()
    let aborted = false
    const outcome = await runCaptureTransfers(orderCapturesForTransfer(captures), {
      isAborted: () => aborted,
      before: async () => true,
      download: async (c) => {
        phone.disk.set(c.capture_id, c.total_size)
        aborted = true // cancel lands after the last byte
        return null
      },
      persist: async (c) => {
        phone.index.set(c.capture_id, {name: c.capture_id, modified: c.timestamp})
      },
      after: () => {},
      onFailure: () => {},
    })
    expect(outcome).toBe("aborted")
    expect([...phone.index.keys()]).toEqual(["D_photo_small"])
  })

  it("rethrows a cancel that is not flagged as an abort", async () => {
    await expect(
      runCaptureTransfers(captures, {
        isAborted: () => false,
        before: async () => true,
        download: async () => {
          throw new Error("Sync cancelled")
        },
        persist: async () => {},
        after: () => {},
        onFailure: () => {},
      }),
    ).rejects.toThrow("Sync cancelled")
  })

  it("fails only the broken item and carries on with the rest", async () => {
    const phone = makePhone()
    const failed: string[] = []
    const outcome = await runCaptureTransfers(orderCapturesForTransfer(captures), {
      isAborted: () => false,
      before: async () => true,
      download: async (c) => {
        if (c.capture_id === "B_photo") throw new Error("SHA-256 mismatch")
        phone.disk.set(c.capture_id, c.total_size)
        return null
      },
      persist: async (c) => {
        phone.index.set(c.capture_id, {name: c.capture_id, modified: c.timestamp})
      },
      after: () => {},
      onFailure: (c) => failed.push(c.capture_id),
    })
    expect(outcome).toBe("completed")
    expect(failed).toEqual(["B_photo"])
    expect(phone.index.size).toBe(4)
  })
})
