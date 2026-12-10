/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"
import {miniappOpenLink, tailscaleServeUrl} from "./tailscale"

// As `tailscale serve status --json` prints it.
const STATUS = {
  TCP: {"443": {HTTPS: true}, "8443": {HTTPS: true}},
  Web: {
    "laptop.tail1234.ts.net:443": {Handlers: {"/": {Proxy: "http://localhost:3150"}}},
    "laptop.tail1234.ts.net:8443": {Handlers: {"/": {Proxy: "http://localhost:3160"}}},
  },
}

describe("the tailnet URL of the dev server", () => {
  test("is the HTTPS address whose root proxies to its port", () => {
    expect(tailscaleServeUrl(STATUS, 3160)).toBe("https://laptop.tail1234.ts.net:8443/")
    expect(tailscaleServeUrl(STATUS, 3150)).toBe("https://laptop.tail1234.ts.net/")
  })

  test("is null when nothing serves the port", () => {
    expect(tailscaleServeUrl(STATUS, 3000)).toBeNull()
    expect(tailscaleServeUrl({}, 3160)).toBeNull()
    expect(tailscaleServeUrl(null, 3160)).toBeNull()
  })

  test("opens through the open link", () => {
    expect(miniappOpenLink("https://laptop.tail1234.ts.net:8443/")).toBe(
      "https://apps.mentraglass.com/open?url=https%3A%2F%2Flaptop.tail1234.ts.net%3A8443%2F",
    )
  })
})
