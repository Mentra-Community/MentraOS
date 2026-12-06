import {ConfigPlugin, withAppDelegate} from "@expo/config-plugins"
import {mergeContents} from "@expo/config-plugins/build/utils/generateCode"

/**
 * The iOS side of plugins/android.ts's withLargeScreenRotation: phones stay in
 * portrait, and a screen whose shorter side is at least 600 points (an
 * unfolded foldable iPhone) follows the device's rotation.
 *
 * Info.plist lists every orientation, so iOS knows the app can fill a
 * landscape screen; a portrait-only app is letterboxed into a portrait window
 * there. The AppDelegate narrows that list to portrait on phone-sized screens.
 * UIKit asks again on every rotation, so folding or unfolding changes the
 * answer from the next rotation on. The iOS app on a Mac keeps its portrait
 * window.
 */
const withIosLargeScreenRotation: ConfigPlugin = (config) =>
  withAppDelegate(config, (config) => {
    if (config.modResults.language !== "swift") {
      throw new Error("withIosLargeScreenRotation expects a Swift AppDelegate")
    }
    config.modResults.contents = mergeContents({
      src: config.modResults.contents,
      newSrc: [
        "  public override func application(",
        "    _ application: UIApplication,",
        "    supportedInterfaceOrientationsFor window: UIWindow?",
        "  ) -> UIInterfaceOrientationMask {",
        "    let declared = super.application(application, supportedInterfaceOrientationsFor: window)",
        "    if ProcessInfo.processInfo.isiOSAppOnMac { return declared.intersection(.portrait) }",
        "    let screen = window?.windowScene?.screen.bounds.size",
        "    let shorterSide = screen.map { min($0.width, $0.height) } ?? 0",
        "    return shorterSide >= 600 ? declared : declared.intersection([.portrait, .portraitUpsideDown])",
        "  }",
        "",
      ].join("\n"),
      tag: "mentra-ios-large-screen-rotation",
      anchor: /^(public )?class AppDelegate\b.*\{$/,
      offset: 1,
      comment: "//",
    }).contents
    return config
  })

export default withIosLargeScreenRotation
