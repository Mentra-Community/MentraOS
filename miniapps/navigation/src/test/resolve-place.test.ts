import {describe, expect, mock, test} from "bun:test"

import type {PlaceDetails, PlaceSuggestion} from "../background/lib/places"
import {errorMessage, placeSearchQuery, resolvePlace, tooFarReason} from "../background/lib/resolvePlace"

const ME = {lat: 37.7768, lng: -122.4224} // San Francisco

function place(id: string, name: string, lat: number, lng: number): PlaceDetails {
  return {placeId: id, name, address: `${name} address`, lat, lng}
}

function deps(places: PlaceDetails[], suggestions?: PlaceSuggestion[]) {
  const byId = new Map(places.map((p) => [p.placeId, p]))
  return {
    autocomplete: mock(async (_q: string, _near?: {lat: number; lng: number}) =>
      suggestions ?? places.map((p) => ({placeId: p.placeId, mainText: p.name, secondaryText: ""})),
    ),
    details: mock(async (id: string) => {
      const p = byId.get(id)
      if (!p) throw {code: "INTERNAL", message: "mapbox place details failed: 404"}
      return p
    }),
  }
}

describe("placeSearchQuery", () => {
  test("drops the words that only say near me", () => {
    expect(placeSearchQuery("nearest Starbucks")).toEqual({search: "Starbucks", wantsNearest: true})
    expect(placeSearchQuery("a nearby Mexican restaurant")).toEqual({search: "Mexican restaurant", wantsNearest: true})
    expect(placeSearchQuery("the nearest coffee shop")).toEqual({search: "coffee shop", wantsNearest: true})
    expect(placeSearchQuery("pharmacy near me")).toEqual({search: "pharmacy", wantsNearest: true})
    expect(placeSearchQuery("pharmacy")).toEqual({search: "pharmacy", wantsNearest: false})
    expect(placeSearchQuery("369 Hayes St, San Francisco")).toEqual({search: "369 Hayes St, San Francisco", wantsNearest: false})
  })
})

describe("errorMessage", () => {
  test("reads the host's plain {code, message} rejection", () => {
    expect(errorMessage({code: "INTERNAL", message: "mapbox directions failed: 422"})).toBe("mapbox directions failed: 422 (INTERNAL)")
    expect(errorMessage(new Error("boom"))).toBe("boom")
    expect(errorMessage("text")).toBe("text")
  })
})

describe("resolvePlace", () => {
  test("nearest X picks the nearest local candidate, not the provider's far first", async () => {
    const d = deps([
      place("sonoma", "Sonoma's Best Coffee Shop", 38.2919, -122.458), // ~57 km
      place("far-local", "Coffee Shop A", 37.8044, -122.2712), // Oakland ~14 km
      place("near", "Coffee Shop B", 37.7772, -122.4231), // ~80 m
    ])
    const res = await resolvePlace("the nearest coffee shop", ME, d)
    expect(res.ok && res.place.placeId).toBe("near")
    expect(d.autocomplete.mock.calls[0]).toEqual(["coffee shop", ME])
  })

  test("a plain query keeps the provider's first when it is close", async () => {
    const d = deps([place("first", "Walgreens", 37.7849, -122.4294), place("nearer", "CVS", 37.777, -122.4226)])
    const res = await resolvePlace("pharmacy", ME, d)
    expect(res.ok && res.place.placeId).toBe("first")
  })

  test("a plain query whose first match is far takes a nearer one; a far landmark stays", async () => {
    const d = deps([place("hayward", "The Mexican Restaurant", 37.6688, -122.0808), place("sf", "La Taqueria", 37.7509, -122.418)])
    const res = await resolvePlace("Mexican restaurant", ME, d)
    expect(res.ok && res.place.placeId).toBe("sf")
    const far = deps([place("toronto", "CN Tower", 43.6426, -79.3871)])
    const tower = await resolvePlace("CN Tower", ME, far)
    expect(tower.ok && tower.place.placeId).toBe("toronto")
  })

  test("no match says so, with the query", async () => {
    const res = await resolvePlace("pharmacy", ME, deps([]))
    expect(res).toEqual({ok: false, error: 'No place found near you for "pharmacy".'})
  })

  test("a failed search says why instead of [object Object]", async () => {
    const d = {
      autocomplete: mock(async () => {
        throw {code: "INTERNAL", message: "mapbox place autocomplete failed: 500"}
      }),
      details: mock(async () => place("x", "x", 0, 0)),
    }
    const res = await resolvePlace("pharmacy", ME, d)
    expect(res).toEqual({ok: false, error: 'Place search failed for "pharmacy": mapbox place autocomplete failed: 500 (INTERNAL)'})
  })

  test("without a position, the provider's first, one lookup", async () => {
    const d = deps([place("a", "A", 1, 1), place("b", "B", 2, 2)])
    const res = await resolvePlace("A", undefined, d)
    expect(res.ok && res.place.placeId).toBe("a")
    expect(d.details).toHaveBeenCalledTimes(1)
  })
})

describe("tooFarReason", () => {
  const km = (m: number) => `${Math.round(m / 1000)} km`
  const pepita = place("p", "Pepita", 29.6, -98.4)

  test("a walk to the only, far-away match is refused with the match named", () => {
    const why = tooFarReason("Pepito Hayes", {...pepita, address: "Pepita, San Antonio, Texas 78261"}, 2_390_316, "walking", km)
    expect(why).toContain('No place called "Pepito Hayes" near you')
    expect(why).toContain("Pepita (Pepita, San Antonio, Texas 78261)")
    expect(why).toContain("2390 km away, too far to walk")
  })

  test("near places, unknown distances and driving are left alone", () => {
    expect(tooFarReason("Papito Hayes", pepita, 529, "walking", km)).toBeNull()
    expect(tooFarReason("Papito Hayes", pepita, null, "walking", km)).toBeNull()
    expect(tooFarReason("Los Angeles", pepita, 560_000, "driving", km)).toBeNull()
    expect(tooFarReason("Pepito Hayes", pepita, 2_390_316, "cycling", km)).toContain("too far to cycle")
  })
})
