import { describe, expect, test } from "bun:test"
import { Lc3Decoders } from "./decoders"

type Fake = { frameBytes: number }

/** A create() whose builds finish only when the test says so. */
function slowCreate() {
  const pending: Array<() => void> = []
  const built: number[] = []
  const create = (frameBytes: number) =>
    new Promise<Fake>((resolve) => {
      built.push(frameBytes)
      pending.push(() => resolve({ frameBytes }))
    })
  const finishOne = async () => {
    pending.shift()?.()
    await Bun.sleep(0)
  }
  return { create, built, finishOne }
}

describe("Lc3Decoders", () => {
  test("the frame size arriving while the attach's decoder builds still wins", async () => {
    const { create, built, finishOne } = slowCreate()
    const decoders = new Lc3Decoders<Fake>(create, () => {})
    const attached = decoders.attach("u")
    const codec = decoders.setFrameBytes("u", 60)
    await finishOne() // the default 20-byte decoder lands after SET_CODEC
    expect(decoders.get("u")).toBeUndefined()
    await finishOne()
    await Promise.all([attached, codec])
    expect(decoders.get("u")?.frameBytes).toBe(60)
    expect(built).toEqual([20, 60])
  })

  test("a frame size known before attach builds once", async () => {
    const { create, built, finishOne } = slowCreate()
    const decoders = new Lc3Decoders<Fake>(create, () => {})
    await decoders.setFrameBytes("u", 40)
    const attached = decoders.attach("u")
    await finishOne()
    await attached
    expect(decoders.get("u")?.frameBytes).toBe(40)
    expect(built).toEqual([40])
  })

  test("detach during a build keeps nothing", async () => {
    const { create, finishOne } = slowCreate()
    const decoders = new Lc3Decoders<Fake>(create, () => {})
    const attached = decoders.attach("u")
    decoders.detach("u")
    await finishOne()
    await attached
    expect(decoders.get("u")).toBeUndefined()
  })

  test("a failed build is reported and the next frame size builds again", async () => {
    const errors: unknown[] = []
    let fail = true
    const decoders = new Lc3Decoders<Fake>(async (frameBytes) => {
      if (fail) throw new Error("wasm")
      return { frameBytes }
    }, (err) => errors.push(err))
    await decoders.attach("u")
    expect(errors).toHaveLength(1)
    fail = false
    await decoders.setFrameBytes("u", 60)
    expect(decoders.get("u")?.frameBytes).toBe(60)
  })
})
