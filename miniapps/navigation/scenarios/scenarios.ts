/**
 * Maps' screens, as scenarios on the miniapp harness: `bun run scenarios`.
 *
 * The map itself doesn't draw there (see navigation.ts), so these cover what is around it: the search, the drawers
 * over the map, the trip's bar, and the pages opened over the map: Settings, from the Mentra App's capsule menu, and
 * Add a place.
 */
import type {Scenario} from "@mentra/miniapp-harness"

const FERRY_BUILDING = {
  placeId: "ferry-building",
  name: "Ferry Building",
  address: "1 Ferry Building, San Francisco, CA",
  lat: 37.7955,
  lng: -122.3937,
}

/** What the phone kept: a home, a work, a starred place and two searches. */
const PLACES = {
  savedPlaces: JSON.stringify([
    {
      placeId: "home",
      name: "24th Street",
      address: "3250 24th St, San Francisco, CA",
      lat: 37.7524,
      lng: -122.4148,
      type: "home",
      savedName: "Home",
    },
    {
      placeId: "work",
      name: "Mint Plaza",
      address: "14 Mint Plaza, San Francisco, CA",
      lat: 37.7826,
      lng: -122.4079,
      type: "work",
      savedName: "Work",
    },
    {...FERRY_BUILDING, savedName: "Saturday market"},
  ]),
  recentSearches: JSON.stringify([
    {
      placeId: "dolores",
      name: "Dolores Park",
      address: "Dolores St & 19th St, San Francisco, CA",
      lat: 37.7596,
      lng: -122.4269,
    },
    {
      placeId: "library",
      name: "Main Library",
      address: "100 Larkin St, San Francisco, CA",
      lat: 37.7793,
      lng: -122.4158,
    },
  ]),
}

/**
 * How long what moves over the map takes to come to rest: the drawer and the trip's bar rising, a page sliding in,
 * the search's panel appearing. They are moved by script, which a screenshot doesn't finish as it does a CSS
 * animation, so a shot taken sooner catches them part way and differs from run to run. Only shots wait for it.
 */
const AT_REST_MS = 1200

/** The drawer's Add place tile, whose two words are on two lines. */
const ADD_PLACE = /^Add\s*place$/

export const SCENARIOS: Scenario[] = [
  {
    name: "home",
    about: "A first open: the search beside the capsule menu, and the drawer's empty Home and Work",
    steps: [{open: ""}, {see: "No saved places or recent searches"}, {wait: AT_REST_MS}, {shot: "home"}],
  },
  {
    name: "saved-places",
    about: "The drawer lists what the phone kept, and the search opens over the map with the same places",
    storage: PLACES,
    steps: [
      {open: ""},
      {see: "Saturday market"},
      {wait: AT_REST_MS},
      {shot: "home"},
      {fill: "Where to?", text: ""},
      {see: "Dolores Park"},
      {wait: AT_REST_MS},
      {shot: "search"},
      {fill: "Where to?", text: "zzz"},
      {see: "No places found. Try another name or address."},
      {wait: AT_REST_MS},
      {shot: "search-empty"},
    ],
  },
  {
    name: "settings",
    about: "Settings opens from the capsule menu's gear and Back returns to the map",
    steps: [
      {open: ""},
      {tap: "Settings"},
      {see: "Spoken directions"},
      {wait: AT_REST_MS},
      {shot: "settings"},
      {tap: "Km"},
      {tap: "Back"},
      {see: "No saved places or recent searches"},
      {notSee: "Spoken directions"},
      {tap: "Settings"},
      {see: "Spoken directions"},
    ],
  },
  {
    name: "add-place",
    about: "Add a place opens over the map, with its Save button, and Back returns to the map",
    steps: [
      {open: ""},
      {tap: ADD_PLACE},
      {see: "Use my current location"},
      {see: "Save place"},
      {wait: AT_REST_MS},
      {shot: "add-place"},
      {tap: "Back"},
      {see: "No saved places or recent searches"},
      {notSee: "Use my current location"},
    ],
  },
  {
    name: "trip",
    about: "A trip: the direction's card under the capsule menu, and the bar with End at the foot",
    steps: [
      {open: ""},
      {see: "No saved places or recent searches"},
      {
        call: "nav:start",
        payload: {
          stops: [{lat: FERRY_BUILDING.lat, lng: FERRY_BUILDING.lng}],
          mode: "walking",
          destinationName: FERRY_BUILDING.name,
        },
      },
      {see: "End"},
      {wait: AT_REST_MS},
      {shot: "trip"},
      {tap: "Settings"},
      {see: "Spoken directions"},
      {tap: "Back"},
      {tap: "End"},
      {see: "No saved places or recent searches"},
    ],
  },
]
