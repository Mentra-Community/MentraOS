/**
 * Resolve a spoken destination ("nearest Starbucks", "a nearby Mexican
 * restaurant", "pharmacy", "369 Hayes St") to one place, near the wearer.
 *
 * Place search (Mapbox Search Box through the cloud) only *biases* by
 * proximity: a literal name match far away still outranks a nearby place, so
 * "the nearest coffee shop" from San Francisco came back as "Sonoma's Best
 * Coffee Shop", 70 km away. So: drop the words that only say "near me" before
 * searching, look up the first few suggestions' coordinates, and prefer one
 * close to the wearer.
 */

import {haversineMeters, type LatLng} from "./geometry"
import type {PlaceDetails, PlaceSuggestion} from "./places"

/** A place this far from the wearer or nearer counts as local. */
export const LOCAL_RADIUS_M = 50_000
/** The provider's first suggestion is kept, for a query that didn't ask for the nearest, when it is this close. */
export const NEAR_ENOUGH_M = 5_000
/** How many suggestions get their coordinates looked up when the wearer's position is known. */
export const MAX_CANDIDATES = 5

const NEAR_WORDS =
  /\b(?:nearest|closest|nearby|near\s+(?:me|here|by)|close\s+(?:by|to\s+me)|around\s+(?:me|here)|in\s+the\s+area)\b/i

/**
 * The query to search for, without the words that only say "near me", and
 * whether it asked for the nearest one. "the nearest coffee shop" →
 * {search: "coffee shop", wantsNearest: true}.
 */
export function placeSearchQuery(query: string): {search: string; wantsNearest: boolean} {
  const trimmed = query.trim()
  const wantsNearest = NEAR_WORDS.test(trimmed)
  const search = trimmed
    .replace(new RegExp(NEAR_WORDS.source, "gi"), " ")
    .replace(/^\s*(?:the|a|an|some|any)\s+/i, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s,]+|[\s,]+$/g, "")
  return {search: search || trimmed, wantsNearest}
}

/**
 * Any failure value as readable text. The SDK's host requests reject with a
 * plain `{code, message}` object, not an Error, and `String()` of that is
 * "[object Object]" — which is how start_navigation came to fail with no reason.
 */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  if (typeof err === "string") return err
  if (err && typeof err === "object") {
    const {message, code} = err as {message?: unknown; code?: unknown}
    if (typeof message === "string" && message) return typeof code === "string" && code ? `${message} (${code})` : message
    try {
      return JSON.stringify(err)
    } catch {
      /* fall through */
    }
  }
  return String(err)
}

export type ResolvePlaceDeps = {
  autocomplete: (query: string, near: LatLng | undefined) => Promise<PlaceSuggestion[]>
  details: (placeId: string) => Promise<PlaceDetails>
}

export type ResolvedPlace = {ok: true; place: PlaceDetails; distanceM: number | null} | {ok: false; error: string}

/**
 * Search for `query` near `near` and pick one place:
 * - "nearest X" / "X nearby": the nearest local suggestion;
 * - otherwise the provider's first suggestion when it's within a few km
 *   (it knows a named place best), else the nearest local one;
 * - with nothing local (a far-away landmark), the provider's first.
 * Never throws; a failure says why, in words the assistant can repeat.
 */
export async function resolvePlace(query: string, near: LatLng | undefined, deps: ResolvePlaceDeps): Promise<ResolvedPlace> {
  const {search, wantsNearest} = placeSearchQuery(query)
  let suggestions: PlaceSuggestion[]
  try {
    suggestions = await deps.autocomplete(search, near)
    if (!suggestions.length && search !== query.trim()) suggestions = await deps.autocomplete(query.trim(), near)
  } catch (err) {
    return {ok: false, error: `Place search failed for "${query}": ${errorMessage(err)}`}
  }
  if (!suggestions.length) {
    return {ok: false, error: `No place found${near ? " near you" : ""} for "${query}".`}
  }

  if (!near) {
    try {
      return {ok: true, place: await deps.details(suggestions[0].placeId), distanceM: null}
    } catch (err) {
      return {ok: false, error: `Couldn't look up "${suggestions[0].mainText || query}": ${errorMessage(err)}`}
    }
  }

  const looked = await Promise.all(
    suggestions.slice(0, MAX_CANDIDATES).map(async (s, rank) => {
      try {
        const place = await deps.details(s.placeId)
        return {rank, place, distanceM: haversineMeters(near, place)}
      } catch (err) {
        return {rank, error: errorMessage(err)}
      }
    }),
  )
  const found = looked.flatMap((c) => ("place" in c && c.place ? [c as {rank: number; place: PlaceDetails; distanceM: number}] : []))
  if (!found.length) {
    const firstError = looked.find((c) => "error" in c) as {error: string} | undefined
    return {ok: false, error: `Couldn't look up "${suggestions[0].mainText || query}": ${firstError?.error ?? "no coordinates"}`}
  }
  const local = found.filter((c) => c.distanceM <= LOCAL_RADIUS_M).sort((a, b) => a.distanceM - b.distanceM)
  const first = found.reduce((a, b) => (b.rank < a.rank ? b : a))
  const pick = !local.length ? first : wantsNearest ? local[0] : first.distanceM <= NEAR_ENOUGH_M ? first : local[0]
  return {ok: true, place: pick.place, distanceM: pick.distanceM}
}

/** Walking or cycling to a place farther than this is a wrong match, not a trip: the directions service refuses it. */
export const MAX_SELF_POWERED_M = LOCAL_RADIUS_M

/**
 * Why a spoken place can't be walked or cycled to: the only match is far away ("Pepito Hayes" → Pepita, San
 * Antonio, Texas, from San Francisco), usually a misheard or misspelled name. Null when the trip is fine.
 */
export function tooFarReason(query: string, place: PlaceDetails, distanceM: number | null, mode: string, describe: (m: number) => string): string | null {
  if (distanceM === null || distanceM <= MAX_SELF_POWERED_M || (mode !== "walking" && mode !== "cycling")) return null
  const where = place.address && place.address !== place.name ? `${place.name} (${place.address})` : place.name
  return `No place called "${query}" near you: the closest match, ${where}, is ${describe(distanceM)} away, too far to ${mode === "walking" ? "walk" : "cycle"}. The name may be misheard or spelled differently: ask for the exact name or the street address.`
}
