import {createContext} from "react"

/**
 * A screen's Back, as its Header gives it to the Screen around it on a screen with its status in a column at the side
 * (iPhone Duo folded, or opened in landscape). The system puts an app's Back in that column, so the Screen draws it
 * there, a round button under the capsule when the screen has one, and the Header draws no chevron. Null outside a
 * Screen: the Header then keeps its chevron.
 */
export const ColumnBackContext = createContext<((onPress: (() => void) | null) => void) | null>(null)
