/**
 * The patched react-native-webview takes a message for the page's bridge only from the page itself
 * (patches/react-native-webview@14.0.1.patch). Every frame in a page can reach that bridge: Android gives each one
 * the page's `window.ReactNativeWebView`, and iOS answers its handler by name. A frame can show anything, a stream's
 * player or a map, and what it posts must never count as the miniapp's. These read the installed native sources, so
 * they fail when the patch isn't applied or loses the check; that a phone refuses a frame is
 * `miniapp-page-controls-android`'s to show, with Page Test's frame.
 */
import {readFileSync} from "fs"
import {join} from "path"

const source = (path: string) =>
  readFileSync(join(__dirname, "../../../../node_modules/react-native-webview", path), "utf8")

/** `text` from `start` up to `end`, both required. */
function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start)
  expect(from).toBeGreaterThanOrEqual(0)
  const to = text.indexOf(end, from)
  expect(to).toBeGreaterThan(from)
  return text.slice(from, to)
}

test("Android: the page's message listener returns on a frame's message before it reaches the app", () => {
  const java = source("android/src/main/java/com/reactnativecommunity/webview/RNCWebView.java")
  const listener = between(java, "public void onPostMessage(", "WebViewCompat.addWebMessageListener(")
  expect(listener).toMatch(/if \(!isMainFrame\) \{\s*return;\s*\}\s*RNCWebView\.this\.onMessage\(/)
  // The one way a message from that listener reaches the app.
  expect(listener.match(/onMessage\(/g)).toHaveLength(1)
})

test("iOS and Mac: the page's message handler returns on a frame's message before it reaches the app", () => {
  const objc = source("apple/RNCWebViewImpl.m")
  const handler = between(objc, "didReceiveScriptMessage:(WKScriptMessage *)message", "- (void)setSource:")
  expect(handler).toMatch(
    /isEqualToString:MessageHandlerName\]\) \{[^}]*?if \(!message\.frameInfo\.isMainFrame\) \{\s*return;\s*\}\s*if \(_onMessage\)/,
  )
  expect(handler.match(/_onMessage\(/g)).toHaveLength(1)
})
