/**
 * @fileoverview The loopback port check still fails on a leaked listener. (A
 * port held only as an outbound connection's ephemeral source port, which it
 * no longer counts, cannot be made on demand here: the kernel chooses those.)
 */

import {expect, test} from "bun:test"
import {createServer} from "node:net"

import {expectLoopbackPortsFree, occupy} from "./loopback"

/** A port free on 127.0.0.1 right now, outside the CLI's own. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()))
  const {port} = server.address() as {port: number}
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

test("a listener left on a port fails the check", async () => {
  const port = await freePort()
  const release = await occupy(port)
  try {
    await expect(expectLoopbackPortsFree([port])).rejects.toThrow(`loopback ports still in use: ${port}`)
  } finally {
    await release()
  }
  await expectLoopbackPortsFree([port])
})
