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
 * The iOS app on a Mac keeps its portrait window.
 *
 * UIKit keeps the AppDelegate's answer until the app says it changed, so the
 * AppDelegate watches each scene's geometry and asks UIKit to ask again when
 * folding or unfolding moves the scene across the 600-point line. When UIKit
 * asks before the scene has a window, the answer comes from the app's scene.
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
        "    let scene = window?.windowScene ?? application.connectedScenes.compactMap { $0 as? UIWindowScene }.first",
        "    guard let scene else { return declared.intersection([.portrait, .portraitUpsideDown]) }",
        "    let large = LargeScreenRotation.shared.watch(scene)",
        "    return large ? declared : declared.intersection([.portrait, .portraitUpsideDown])",
        "  }",
        "",
        "  /// Remembers each scene's answer and asks UIKit again when its geometry changes it.",
        "  private final class LargeScreenRotation {",
        "    static let shared = LargeScreenRotation()",
        "    private var observations: [ObjectIdentifier: NSKeyValueObservation] = [:]",
        "    private var answers: [ObjectIdentifier: Bool] = [:]",
        "",
        "    static func isLarge(_ scene: UIWindowScene) -> Bool {",
        "      let size = scene.screen.bounds.size",
        "      return min(size.width, size.height) >= 600",
        "    }",
        "",
        "    func watch(_ scene: UIWindowScene) -> Bool {",
        "      let id = ObjectIdentifier(scene)",
        "      let large = Self.isLarge(scene)",
        "      answers[id] = large",
        "      if observations[id] == nil {",
        "        observations[id] = scene.observe(\\.effectiveGeometry, options: [.new]) { scene, _ in",
        "          DispatchQueue.main.async { LargeScreenRotation.shared.geometryChanged(scene) }",
        "        }",
        "      }",
        "      return large",
        "    }",
        "",
        "    private func geometryChanged(_ scene: UIWindowScene) {",
        "      let id = ObjectIdentifier(scene)",
        "      let large = Self.isLarge(scene)",
        "      guard answers[id] != large else { return }",
        "      answers[id] = large",
        "      for window in scene.windows {",
        "        window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()",
        "      }",
        "    }",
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
