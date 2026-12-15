/**
 * @fileoverview useCapsuleHeaderStyle — ready-to-spread React CSS props that
 * vertically align a header row with the host's floating capsule menu.
 *
 * Use this when you want full control over header markup but want the
 * alignment math done for you. If you just want a stock header, use
 * <MiniappHeader> instead.
 *
 * Example:
 *   const style = useCapsuleHeaderStyle()
 *   <header style={style}>
 *     <h1>Hello</h1>
 *   </header>
 */

import type {CSSProperties} from "react"

import {getCapsuleHeaderPaddingRight} from "./capsuleHeaderLayout"
import {MINIAPP_PAGE_WIDTH} from "./MiniappColumn"
import {useSafeArea} from "./useSafeArea"

export interface UseCapsuleHeaderStyleOptions {
  /** Extra left padding beyond the safe area. Default 20px. */
  leftPadding?: number
  /** Extra space between the header content and the capsule menu. Default 16px. */
  rightGap?: number
  /** Fallback header height when no capsule menu is present. Default 32px. */
  fallbackHeight?: number
  /** Fallback top margin when no capsule menu is present. Default 16px. */
  fallbackMarginTop?: number
  /**
   * The width of the page's column the header lines up with on a wide window (`MiniappColumn`). Default 672px; pass
   * null for a header that runs the window's full width.
   */
  pageWidth?: number | null
}

export function useCapsuleHeaderStyle(options: UseCapsuleHeaderStyleOptions = {}): CSSProperties {
  const {
    leftPadding = 20,
    rightGap = 16,
    fallbackHeight = 32,
    fallbackMarginTop = 16,
    pageWidth = MINIAPP_PAGE_WIDTH,
  } = options
  const {insets, capsuleMenu} = useSafeArea()

  const height = capsuleMenu?.height ?? fallbackHeight
  const center = capsuleMenu ? capsuleMenu.top + capsuleMenu.height / 2 - insets.top : fallbackMarginTop + height / 2
  const marginTop = Math.max(0, center - height / 2)
  // On a window wider than the page's column, the header's content starts and ends where the column does.
  const contentWidth = typeof window === "undefined" ? 0 : window.innerWidth - insets.left - insets.right
  const columnInset = pageWidth && contentWidth > pageWidth ? (contentWidth - pageWidth) / 2 : 0
  const paddingLeft = leftPadding + columnInset
  const capsulePadding = capsuleMenu
    ? typeof window === "undefined"
      ? capsuleMenu.width + rightGap
      : getCapsuleHeaderPaddingRight(capsuleMenu, window.innerWidth, insets.right, rightGap)
    : leftPadding
  const paddingRight = Math.max(capsulePadding, paddingLeft)

  return {
    display: "flex",
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft,
    paddingRight,
    marginTop,
    height,
  }
}
