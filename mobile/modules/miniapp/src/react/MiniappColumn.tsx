/**
 * @fileoverview MiniappColumn — the page's content at a width that reads well on any window.
 *
 * A phone's width needs nothing. On a wide window (a foldable opened, a tablet), text that runs edge to edge is too
 * long to read and buttons too wide to look like buttons. The Mentra App's own screens keep to a centred column 672
 * points wide, and buttons stop at 480; this gives a miniapp's page the same. Put a screen's content in one:
 *
 *   <MiniappColumn>…the page…</MiniappColumn>
 *   <MiniappColumn width="button"><button>Start</button></MiniappColumn>
 *
 * The page's background stays outside it, so it still reaches the edges. `MiniappHeader` and `MiniappTabs` line up
 * with it by themselves.
 */
import type {CSSProperties, HTMLAttributes, ReactNode} from "react"

/** The widest a page's content gets: the width of the Mentra App's own screens. */
export const MINIAPP_PAGE_WIDTH = 672
/** The widest a full-width button gets. */
export const MINIAPP_BUTTON_WIDTH = 480

export interface MiniappColumnProps extends HTMLAttributes<HTMLDivElement> {
  /** `"page"` (672) for content, `"button"` (480) for full-width buttons, or a width of your own. Default `"page"`. */
  width?: "page" | "button" | number
  children?: ReactNode
}

export function MiniappColumn({width = "page", style, children, ...rest}: MiniappColumnProps): ReactNode {
  const maxWidth = width === "page" ? MINIAPP_PAGE_WIDTH : width === "button" ? MINIAPP_BUTTON_WIDTH : width
  const column: CSSProperties = {
    boxSizing: "border-box",
    width: "100%",
    maxWidth,
    marginLeft: "auto",
    marginRight: "auto",
  }
  return (
    <div {...rest} style={{...column, ...style}}>
      {children}
    </div>
  )
}
