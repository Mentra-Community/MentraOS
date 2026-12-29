import {spacing} from "@/theme"

/** Every size of the Gallery's photo wall and of the controls floating over it, in one place. */
export const GALLERY = {
  /** The hairline between two tiles, and between two rows. */
  gap: 1,
  /** A row aims for this share of the screen's width in height, and is never taller than the screen is wide. */
  targetRowHeight: 0.45,
  maxRowHeight: 1,
  /**
   * The shape a tile is laid out in until its picture has loaded and reported its own. The glasses' photos are 4:3,
   * and so are the thumbnails they make of their videos, which is what a video's tile shows.
   */
  photoAspectRatio: 4 / 3,
  /**
   * The host's capsule (minimize and close), which CapsuleMenu draws over the top right of the screen: an 80 x 32
   * pill, spacing.s2 below the top inset and spacing.s4 from the right edge. Every control floating at the top is as
   * tall as it and on its line, and nothing of Gallery's goes in its corner or immediately left of it.
   */
  capsule: {width: 80, height: 32, top: spacing.s2, side: spacing.s4},
  /** A floating control is drawn at the capsule's height inside a touch target this tall. */
  touchTarget: 48,
  controlIcon: 20,
  /** The marks in the selection pill, which is taller than the round buttons. */
  selectionIcon: 24,
  // In the 24-unit grid the outline icons are drawn on: about 2 points at this size, the weight of the capsule's marks.
  controlIconStroke: 2.4,
  /** The Sync pill is the screen's one action, and holds a progress bar under its text while syncing. */
  /** The Sync button's height at rest, until it has been laid out and measured. */
  syncButton: {height: 72},
  title: {fontSize: 34, lineHeight: 42},
} as const
