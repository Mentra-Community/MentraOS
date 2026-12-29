/**
 * miniappGlobalsScript — the window.MentraOS globals script injected into
 * miniapp WebViews, built from the screen it is given. No React Native here:
 * `miniappGlobals.ts` gives it the phone's screen and platform, and the miniapp
 * harness (`sdk/miniapp-harness`) injects the same script into its headless
 * Chrome page.
 *
 * Miniapps run locally. This util gives their WebView UI a consistent API
 * for host capabilities, safe-area insets, and capsule-menu geometry.
 */

export interface MiniappSafeArea {
  top: number
  bottom: number
  left: number
  right: number
}

export interface CapsuleMenuRect {
  top: number
  right: number
  bottom: number
  left: number
  width: number
  height: number
}

/**
 * The capsule menu bounding rect in the WebView's own coordinate space.
 *
 * Keep in sync with CapsuleMenu.tsx:
 *   - CapsuleButton is 32 high and 40 wide for each of its buttons: minimize and close (80), and before them the
 *     miniapp's action when it declares one (120)
 *   - Positioned at right = theme.spacing.s4 (16px) in from insets.right, and
 *     top = theme.spacing.s2 (8px) below insets.top
 */
const CAPSULE_MENU_HEIGHT = 32
const CAPSULE_BUTTON_WIDTH = 40
const CAPSULE_MENU_TOP = 8
const CAPSULE_MENU_RIGHT = 16

/**
 * The side of the screen whose status column holds the host's controls, or null where the host draws its capsule over
 * the content. iPhone Duo keeps the clock and an app's own controls in a column at one side, folded and opened in
 * landscape; the host learns it from the system (UIKit's vertical bar edge) and says it here.
 */
export type MiniappSideColumn = "left" | "right" | null

// How the miniapp harness draws a side column as iPhone Duo does, measured on the iOS 27.2 simulator. On the phone the
// system places the controls itself, and moves them when the camera's housing grows; nothing here positions them.
/** The distance from the screen's edge to the line the column's status items are centred on. */
export const SIDE_COLUMN_AXIS = 48
/** Where the system starts an app's own controls in the column, below the status items, while the housing is at rest. */
export const SIDE_COLUMN_CAPSULE_TOP = 174
/** The width of the column's controls, and the height of each of their buttons: the system's 44-point touch target. */
export const SIDE_COLUMN_CONTROL = 44
/** The gap between the capsule and the round buttons under it. */
export const SIDE_COLUMN_GAP = 10
/** How far the tab rail's foot is from the bottom of the screen. */
export const SIDE_COLUMN_RAIL_BOTTOM = 20

/**
 * @param screenWidth       the window's width.
 * @param topInsetOffset    extra top offset to add when the WebView container does
 *   NOT already pad by the safe-area inset (i.e. WebView fills edge-to-edge under
 *   the status bar). Pass `insets.top` in that case, or 0 when the container
 *   already applies top padding.
 * @param rightInsetOffset  the same for the right edge: `insets.right` when the
 *   WebView reaches the side of the screen, as on a foldable's cover screen with
 *   its status area at the side.
 * @param buttons           how many buttons the capsule has before minimize and close: the miniapp's actions, and
 *   the host's own.
 */
export function capsuleMenuRect(
  screenWidth: number,
  topInsetOffset = 0,
  rightInsetOffset = 0,
  buttons = 0,
): CapsuleMenuRect {
  const top = topInsetOffset + CAPSULE_MENU_TOP
  const right = rightInsetOffset + CAPSULE_MENU_RIGHT
  const width = CAPSULE_BUTTON_WIDTH * (2 + buttons)
  return {
    top,
    right,
    bottom: top + CAPSULE_MENU_HEIGHT,
    left: screenWidth - right - width,
    width,
    height: CAPSULE_MENU_HEIGHT,
  }
}

/** The screen's geometry the globals carry, for the window it is given. */
export interface MiniappLayoutOptions {
  safeAreaInsets: MiniappSafeArea
  /** See `BuildMiniappGlobalsOptions.webviewFillsStatusBar`. */
  webviewFillsStatusBar?: boolean
  /** The window's width. */
  screenWidth: number
  /** How many buttons the capsule has before minimize and close: the miniapp's actions, and the host's own. */
  capsuleButtons?: number
  /** See `BuildMiniappGlobalsOptions.sideColumn`. */
  sideColumn?: MiniappSideColumn
}

/** The insets, the capsule menu's rect and the CSS variables that mirror them, for one window size. */
function miniappLayout(opts: MiniappLayoutOptions): {
  safeAreaInsets: MiniappSafeArea
  capsuleMenu: CapsuleMenuRect | null
  sideColumn: MiniappSideColumn
  cssVarsBlock: string
} {
  const insets = opts.safeAreaInsets
  const sideColumn = opts.sideColumn ?? null
  const inColumn = sideColumn !== null
  // The capsule's row as the page would see it over the content: in the side column, the page still gets that row
  // for its header's height and top, but no width to keep clear, since the capsule is in the inset it already pads.
  const row = capsuleMenuRect(
    opts.screenWidth,
    opts.webviewFillsStatusBar ? insets.top : 0,
    opts.webviewFillsStatusBar ? insets.right : 0,
    opts.capsuleButtons,
  )
  const capsule = inColumn ? {...row, left: row.left + row.width, width: 0} : row
  // CSS custom properties that mirror the capsule menu / safe-area data.
  // Miniapp CSS (or Tailwind arbitrary values) can read these without
  // touching JS: e.g. `style="margin-top: var(--mentra-capsule-top)"`.
  const cssVars: Record<string, string> = {
    "--mentra-safe-top": `${insets.top}px`,
    "--mentra-safe-bottom": `${insets.bottom}px`,
    "--mentra-safe-left": `${insets.left}px`,
    "--mentra-safe-right": `${insets.right}px`,
    "--mentra-capsule-top": `${capsule.top}px`,
    "--mentra-capsule-bottom": `${capsule.bottom}px`,
    "--mentra-capsule-left": `${capsule.left}px`,
    "--mentra-capsule-right": `${capsule.right}px`,
    "--mentra-capsule-width": `${capsule.width}px`,
    "--mentra-capsule-height": `${capsule.height}px`,
    "--mentra-capsule-center-y": `${capsule.top + capsule.height / 2}px`,
    // Right-side gutter so content doesn't slide under the capsule:
    // host right offset + capsule width + 16px breathing room.
    "--mentra-capsule-gutter": `${inColumn ? insets.right + 16 : capsule.right + capsule.width + 16}px`,
  }
  const cssVarsBlock = Object.entries(cssVars)
    .map(([k, v]) => `${k}: ${v};`)
    .join(" ")
  // `null` in the column: no capsule sits over the page, so its header keeps its own height and both its corners.
  return {safeAreaInsets: insets, capsuleMenu: inColumn ? null : capsule, sideColumn, cssVarsBlock}
}

/** The event a miniapp's page gets on `window` when its insets or capsule menu change after it loaded. */
export const MINIAPP_LAYOUT_EVENT = "mentraos:layout"

/**
 * The script that tells a loaded page its new geometry: a foldable folding or unfolding, or the phone rotating, gives
 * the web view another size and other insets, and the globals the page was loaded with describe the old ones. It
 * updates `window.MentraOS.safeAreaInsets`, `capsuleMenu` and `sideColumn` and the CSS variables, then dispatches
 * `MINIAPP_LAYOUT_EVENT` on `window`. The same when the capsule gains or loses the miniapp's action.
 */
export function miniappLayoutUpdateScript(opts: MiniappLayoutOptions): string {
  const layout = miniappLayout(opts)
  return `
    (function() {
      try {
        var mentra = window.MentraOS || (window.MentraOS = {});
        mentra.safeAreaInsets = ${JSON.stringify(layout.safeAreaInsets)};
        mentra.capsuleMenu = ${JSON.stringify(layout.capsuleMenu)};
        mentra.sideColumn = ${JSON.stringify(layout.sideColumn)};
        var root = document.head || document.documentElement;
        if (root) {
          var styleEl = document.querySelector("style[data-mentra-layout]");
          if (!styleEl) {
            styleEl = document.createElement("style");
            styleEl.setAttribute("data-mentra-layout", "1");
          }
          styleEl.textContent = ":root { ${layout.cssVarsBlock} }";
          // Last in <head>, so it overrides the variables injected at load.
          root.appendChild(styleEl);
        }
        window.dispatchEvent(new Event(${JSON.stringify(MINIAPP_LAYOUT_EVENT)}));
      } catch (_) {}
    })();
    true;
  `
}

/** A host that tells the page how much of it the keyboard covers says so with this in `capabilities`. */
export const MINIAPP_KEYBOARD_CAPABILITY = "keyboard_inset"

/** The event a miniapp's page gets on `window` when the keyboard comes up, changes height or goes down. */
export const MINIAPP_KEYBOARD_EVENT = "mentraos:keyboard"

/** The keyboard as the page is told it. */
export interface MiniappKeyboard {
  /** How much of the web view the keyboard covers, up from its bottom edge, in CSS pixels; 0 while it is down. */
  inset: number
  /** How long the keyboard takes to get there, in milliseconds; 0 when the system doesn't say. */
  duration: number
}

/**
 * The script that tells a loaded page where the keyboard is. A web view on iPhone keeps its size under the keyboard,
 * and its visual viewport doesn't reliably say how much it covers, so the host, which knows the keyboard's frame,
 * says it. It sets `window.MentraOS.keyboard`, the `--mentra-keyboard-inset` and `--mentra-keyboard-duration` CSS
 * variables, then dispatches `MINIAPP_KEYBOARD_EVENT` on `window` with the same `{inset, duration}` as its detail.
 */
export function miniappKeyboardUpdateScript(keyboard: MiniappKeyboard): string {
  const value: MiniappKeyboard = {
    inset: Math.max(0, Math.round(keyboard.inset)),
    duration: Math.max(0, Math.round(keyboard.duration)),
  }
  return `
    (function() {
      try {
        var keyboard = ${JSON.stringify(value)};
        var mentra = window.MentraOS || (window.MentraOS = {});
        mentra.keyboard = keyboard;
        var root = document.head || document.documentElement;
        if (root) {
          var styleEl = document.querySelector("style[data-mentra-keyboard]");
          if (!styleEl) {
            styleEl = document.createElement("style");
            styleEl.setAttribute("data-mentra-keyboard", "1");
            root.appendChild(styleEl);
          }
          styleEl.textContent =
            ":root { --mentra-keyboard-inset: " + keyboard.inset + "px; --mentra-keyboard-duration: " + keyboard.duration + "ms; }";
        }
        window.dispatchEvent(new CustomEvent(${JSON.stringify(MINIAPP_KEYBOARD_EVENT)}, {detail: keyboard}));
      } catch (_) {}
    })();
    true;
  `
}

export type MiniappColorScheme = "light" | "dark"

/** What every host of a miniapp's page offers it; one that draws its Back, action and tabs adds `MINIAPP_CHROME_CAPABILITY`. */
export const MINIAPP_HOST_CAPABILITIES = ["share", "open_url", "copy_clipboard", "download"]

export interface BuildMiniappGlobalsOptions {
  packageName?: string
  capabilities?: string[]
  miniappLocal?: boolean
  miniappDeveloperMode?: boolean
  safeAreaInsets: MiniappSafeArea
  /**
   * True when the WebView container renders edge-to-edge (no padding for the
   * status bar or the screen's sides). In that case the capsule menu rect moves
   * in by the top and right insets so its coords match where it's actually drawn
   * on screen.
   */
  webviewFillsStatusBar?: boolean
  /** Current host color scheme. Miniapps may follow this to match the phone. */
  colorScheme?: MiniappColorScheme
  /** The side whose status column holds the host's controls instead of a capsule over the page; none when absent. */
  sideColumn?: MiniappSideColumn
  /** How many buttons the capsule starts with before minimize and close (the host's "…"); none when absent. */
  capsuleButtons?: number
}

/**
 * Returns the JS string to inject into a miniapp WebView before its content
 * loads. Sets window.MentraOS with the standard fields miniapps read:
 *
 *   window.MentraOS = {
 *     platform, packageName?, capabilities, safeAreaInsets, capsuleMenu, sideColumn,
 *     miniappLocal?, miniappDeveloperMode?
 *   }
 *
 * Also defines a stub window.receiveNativeMessage so the miniapp can safely
 * assign to it before the native bridge wires in.
 */
export function miniappGlobalsScript(
  opts: BuildMiniappGlobalsOptions & {platform: string; screenWidth: number},
): string {
  const layout = miniappLayout(opts)
  const globals: Record<string, unknown> = {
    platform: opts.platform,
    capabilities: opts.capabilities ?? MINIAPP_HOST_CAPABILITIES,
    safeAreaInsets: layout.safeAreaInsets,
    capsuleMenu: layout.capsuleMenu,
    sideColumn: layout.sideColumn,
  }
  if (opts.packageName) globals.packageName = opts.packageName
  if (opts.miniappLocal) globals.miniappLocal = true
  if (opts.miniappDeveloperMode) globals.miniappDeveloperMode = true
  if (opts.colorScheme) globals.colorScheme = opts.colorScheme

  const cssVarsBlock = layout.cssVarsBlock

  // Console-tap shim: wrap console.log/warn/error/info/debug so each call
  // also forwards a `dev_log` envelope back to the phone via
  // ReactNativeWebView.postMessage. Dev mode forwards to the laptop's
  // `mentra-miniapp dev` terminal; non-dev mode falls back to the React
  // Native log stream (Metro / Xcode console / adb logcat) so installed-
  // miniapp errors are still inspectable when there's no laptop sidecar.
  //
  // Also tap window.onerror and window.onunhandledrejection so synchronous
  // throws and unhandled promise rejections surface even when the bundle
  // never gets a chance to call console.error itself.
  const consoleTapBlock = `
    (function() {
      try {
        var levels = ["log", "warn", "error", "info", "debug"];
        var seen = new WeakSet();
        function safeSerialize(arg) {
          if (arg instanceof Error) return {__error: true, message: arg.message, stack: arg.stack};
          if (arg === null || typeof arg !== "object") return arg;
          try {
            return JSON.parse(JSON.stringify(arg, function(k, v) {
              if (v !== null && typeof v === "object") {
                if (seen.has(v)) return "[Circular]";
                seen.add(v);
              }
              return v;
            }));
          } catch (e) {
            try { return String(arg); } catch (_) { return "[unserializable]"; }
          }
        }
        levels.forEach(function(level) {
          var original = console[level];
          if (typeof original !== "function") return;
          console[level] = function() {
            try { original.apply(console, arguments); } catch (_) {}
            try {
              var args = Array.prototype.slice.call(arguments).map(safeSerialize);
              if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
                window.ReactNativeWebView.postMessage(JSON.stringify({
                  payload: {
                    type: "dev_log",
                    level: level,
                    args: args,
                    packageName: (window.MentraOS && window.MentraOS.packageName) || null,
                    timestamp: Date.now()
                  }
                }));
              }
            } catch (_) { /* swallow */ }
          };
        });
      } catch (_) { /* ignore */ }

      // Surface synchronous errors and unhandled promise rejections via the
      // same dev_log channel — many bundle-startup crashes never get to call
      // console.error themselves.
      try {
        window.addEventListener("error", function(e) {
          try {
            if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
              window.ReactNativeWebView.postMessage(JSON.stringify({
                payload: {
                  type: "dev_log",
                  level: "error",
                  args: ["[window.error] " + (e.message || "unknown"), {filename: e.filename, lineno: e.lineno, colno: e.colno, stack: e.error && e.error.stack}],
                  packageName: (window.MentraOS && window.MentraOS.packageName) || null,
                  timestamp: Date.now()
                }
              }));
            }
          } catch (_) {}
        });
        window.addEventListener("unhandledrejection", function(e) {
          try {
            if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
              var reason = e.reason;
              var serialized = reason instanceof Error
                ? {__error: true, message: reason.message, stack: reason.stack}
                : (typeof reason === "object" ? JSON.stringify(reason) : String(reason));
              window.ReactNativeWebView.postMessage(JSON.stringify({
                payload: {
                  type: "dev_log",
                  level: "error",
                  args: ["[unhandledrejection]", serialized],
                  packageName: (window.MentraOS && window.MentraOS.packageName) || null,
                  timestamp: Date.now()
                }
              }));
            }
          } catch (_) {}
        });
      } catch (_) {}
    })();
  `

  // Lock zoom so miniapps feel like apps, not pages: force a non-scalable
  // viewport meta (overriding whatever the miniapp shipped) and disable
  // double-tap-zoom via CSS. Re-applies on DOMContentLoaded in case the
  // miniapp re-writes <head> during boot.
  return `
    window.MentraOS = ${JSON.stringify(globals)};
    window.receiveNativeMessage = window.receiveNativeMessage || function() {};
    (function() {
      // The stylesheet with the CSS variables, once per document. Android runs this script before the
      // document has its <html>; then it goes in the moment <html> appears, before the page is drawn.
      function injectStyle() {
        try {
          if (document.querySelector("style[data-mentra-injected]")) return true;
          var root = document.head || document.documentElement;
          if (!root) return false;
          var styleEl = document.createElement("style");
          styleEl.setAttribute("data-mentra-injected", "1");
          styleEl.textContent =
            ":root { ${cssVarsBlock} }" +
            "html, body { touch-action: manipulation; -ms-content-zooming: none; }";
          root.appendChild(styleEl);
          return true;
        } catch (e) {
          return false;
        }
      }
      if (!injectStyle()) {
        try {
          var styleObserver = new MutationObserver(function() {
            if (injectStyle()) styleObserver.disconnect();
          });
          styleObserver.observe(document, {childList: true, subtree: true});
          document.addEventListener("DOMContentLoaded", function() {
            injectStyle();
            styleObserver.disconnect();
          });
        } catch (e) { /* ignore */ }
      }

      function lockViewport() {
        try {
          var content = "width=device-width, initial-scale=1, maximum-scale=1, minimum-scale=1, user-scalable=no, viewport-fit=cover";
          var existing = document.querySelector('meta[name="viewport"]');
          if (existing) {
            existing.setAttribute("content", content);
          } else {
            var meta = document.createElement("meta");
            meta.setAttribute("name", "viewport");
            meta.setAttribute("content", content);
            (document.head || document.documentElement).appendChild(meta);
          }
        } catch (e) { /* ignore */ }
      }
      lockViewport();
      document.addEventListener("DOMContentLoaded", lockViewport);
    })();
    ${consoleTapBlock}
    true;
  `
}
