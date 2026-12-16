import {create} from "zustand"

import type {MiniappChromeAction} from "@mentra/engine/miniapp-view"

// The column's measurements are the engine's, which the miniapp harness draws from too.
export {SIDE_COLUMN_AXIS, SIDE_COLUMN_CONTROL, SIDE_COLUMN_RAIL_BOTTOM} from "@mentra/engine-host-internal"

/** A miniapp's controls in the column, from the capsule that shows them on a phone. */
export interface ColumnCapsule {
  onMinimize: () => void
  onClose: () => void
  /** The miniapp's own actions, first nearest minimize, and what a press on one does. */
  actions?: readonly MiniappChromeAction[]
  onAction?: (id: string) => void
  /** The glasses are away and the phone is reconnecting to them: the capsule says so. */
  glassesReconnecting?: boolean
  /** Back in the miniapp's own page, when the page has somewhere to go back to. */
  onBack?: (() => void) | null
  /** A dev build's marker: whether its development server answers. Absent for a release. */
  devBuild?: "serving" | "lastSnapshot"
  /** The miniapp is over the app's own screens, as an open miniapp is: their Back is then not the column's. */
  covers?: boolean
}

type Owner = object

interface SideColumnStore {
  /** The side the system draws its status column on (iPhone Duo folded, or opened in landscape), or null: none. */
  edge: "left" | "right" | null
  setEdge: (edge: "left" | "right" | null) => void
  /** The focused screens' own Backs, which their Headers give up to the column: the last is shown. */
  backs: Registration<ScreenBack>[]
  setBack: (owner: Owner, back: ScreenBack | null) => void
  /** The miniapp's controls, while a capsule is shown: the last is shown. */
  capsules: Registration<ColumnCapsule>[]
  setCapsule: (owner: Owner, controls: ColumnCapsule | null) => void
}

/** A screen's Back, from its Header. */
export interface ScreenBack {
  onPress: () => void
  /** The screen is in a miniapp's host, over the app's own screens, as Settings' screens are. */
  over: boolean
}

interface Registration<T> {
  owner: Owner
  value: T
}

/** Puts `value` in the list for `owner`, where it was or else last; null takes the owner's out. */
function register<T>(list: Registration<T>[], owner: Owner, value: T | null): Registration<T>[] {
  const index = list.findIndex((entry) => entry.owner === owner)
  if (value === null) return index === -1 ? list : list.filter((entry) => entry.owner !== owner)
  if (index === -1) return [...list, {owner, value}]
  return list.map((entry) => (entry.owner === owner ? {owner, value} : entry))
}

/**
 * What goes in the side column, which the system draws (`SideColumnBar`): each part registers what it shows there,
 * and only its owner takes it away again, which shows the one before it.
 */
export const useSideColumnStore = create<SideColumnStore>((set) => ({
  edge: null,
  setEdge: (edge) => set({edge}),
  backs: [],
  setBack: (owner, back) => set((state) => ({backs: register(state.backs, owner, back)})),
  capsules: [],
  setCapsule: (owner, controls) => set((state) => ({capsules: register(state.capsules, owner, controls)})),
}))

/**
 * The Back the column shows: the last focused screen's, of those in front: while a miniapp is over the app's screens,
 * only the screens in its host (Settings'). With none, the miniapp page's own.
 */
export function columnBack(state: Pick<SideColumnStore, "backs" | "capsules">): ColumnBack | null {
  const capsule = columnCapsule(state)
  const inFront = capsule?.covers ? state.backs.filter((back) => back.value.over) : state.backs
  const screen = inFront[inFront.length - 1]?.value
  if (screen) return {onPress: screen.onPress, of: "screen"}
  return capsule?.onBack ? {onPress: capsule.onBack, of: "miniapp"} : null
}

/** A Back in the column, and whose: a screen of the app's (its Header's), or the miniapp's page's. */
export interface ColumnBack {
  onPress: () => void
  of: "screen" | "miniapp"
}

/** The miniapp's controls the column shows: the last capsule's. */
export function columnCapsule(state: Pick<SideColumnStore, "capsules">): ColumnCapsule | null {
  return state.capsules[state.capsules.length - 1]?.value ?? null
}

/** The side the system draws its status column on, or null where it draws none. */
export function useColumnEdge(): "left" | "right" | null {
  return useSideColumnStore((state) => state.edge)
}
