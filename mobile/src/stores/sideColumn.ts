import {create} from "zustand"

// The column's measurements are the engine's, which the miniapp harness draws from too.
export {
  SIDE_COLUMN_AXIS,
  SIDE_COLUMN_CAPSULE_TOP,
  SIDE_COLUMN_CONTROL,
  SIDE_COLUMN_GAP,
  SIDE_COLUMN_RAIL_BOTTOM,
} from "@mentra/engine-host-internal"

interface SideColumnStore {
  /** Capsules drawn right now: a screen's own Back goes under one. */
  capsules: number
  capsuleShown: () => () => void
}

/** What is in the side column, for the parts of it drawn by different layers. */
export const useSideColumnStore = create<SideColumnStore>((set) => ({
  capsules: 0,
  capsuleShown: () => {
    set((state) => ({capsules: state.capsules + 1}))
    return () => set((state) => ({capsules: Math.max(0, state.capsules - 1)}))
  },
}))
