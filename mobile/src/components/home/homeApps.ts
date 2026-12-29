import {create} from "zustand"

import {cameraPackageName, mentraAiPackageName, mentraCallPackageName, settingsPackageName} from "@/constants/miniapps"
import {storage} from "@/utils/storage"

/**
 * Home shows eight tiles, two rows of four on a phone and one row of eight on a wide window: six miniapps, then
 * Settings, then More, which lists every miniapp.
 */
export const HOME_APP_LIMIT = 8
const SLOTS = HOME_APP_LIMIT - 2
const STORAGE_KEY = "home_apps"

/**
 * The miniapps a new Home starts with, in order: the default miniapps, then Gallery. Any other miniapp the
 * phone has comes after them, the retired defaults (`RETIRED_DEFAULT_PACKAGES`) an older version installed included.
 */
const FIRST_HOME = [
  mentraAiPackageName,
  mentraCallPackageName,
  "com.mentra.notes",
  "com.mentra.documentation",
  // Gallery, the built-in that shows the glasses' photos.
  cameraPackageName,
]

/** What Home remembers: the miniapps it shows, in order, and every miniapp it has had the chance to show. */
export interface HomeApps {
  shown: string[]
  seen: string[]
}

/**
 * The miniapps Home shows, from what it showed before and what the phone has now (`installed`, Settings left
 * out). A miniapp Home has not seen yet goes first, as does one in `promote`. When there are more than
 * fit, the one opened longest ago leaves; a place left empty by an uninstall goes to the most recently opened of
 * the rest.
 */
export function pickHomeApps(
  saved: HomeApps,
  installed: readonly string[],
  lastOpened: (packageName: string) => number,
  promote?: string,
): HomeApps {
  const has = new Set(installed)
  const firstRun = saved.seen.length === 0
  const seenBefore = new Set(saved.seen)
  let fresh = installed.filter((name) => !seenBefore.has(name))
  if (firstRun) {
    const rank = (name: string) => {
      const index = FIRST_HOME.indexOf(name)
      return index === -1 ? FIRST_HOME.length : index
    }
    fresh = [...fresh].sort((a, b) => rank(a) - rank(b))
  }
  const front = promote && has.has(promote) ? [promote, ...fresh.filter((name) => name !== promote)] : fresh
  const kept = saved.shown.filter((name) => has.has(name) && !front.includes(name))
  while (front.length + kept.length > SLOTS && kept.length > 0) {
    let oldest = kept.length - 1
    for (let index = kept.length - 1; index >= 0; index--) {
      if (lastOpened(kept[index]) < lastOpened(kept[oldest])) oldest = index
    }
    kept.splice(oldest, 1)
  }
  const shown = [...front, ...kept].slice(0, SLOTS)
  if (shown.length < SLOTS) {
    const rest = installed.filter((name) => !shown.includes(name)).sort((a, b) => lastOpened(b) - lastOpened(a))
    shown.push(...rest.slice(0, SLOTS - shown.length))
  }
  return {shown, seen: [...installed]}
}

/** The miniapps Home chooses among: every one the person can open, but Settings (it has its own place). */
export function homeCandidates(apps: readonly {packageName: string; name: string; hidden?: boolean}[]): string[] {
  return apps
    .filter((app) => !app.hidden && app.packageName !== settingsPackageName)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((app) => app.packageName)
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, index) => value === b[index])

function load(): HomeApps {
  const result = storage.load<HomeApps>(STORAGE_KEY)
  if (result.is_ok() && Array.isArray(result.value?.shown) && Array.isArray(result.value?.seen)) return result.value
  return {shown: [], seen: []}
}

interface HomeAppsStore {
  saved: HomeApps
  /** Keep what Home shows now, when it differs from what is saved. */
  keep: (next: HomeApps) => void
}

export const useHomeAppsStore = create<HomeAppsStore>((set, get) => ({
  saved: load(),
  keep: (next) => {
    const {saved} = get()
    if (sameList(saved.shown, next.shown) && sameList(saved.seen, next.seen)) return
    storage.save(STORAGE_KEY, next)
    set({saved: next})
  },
}))
