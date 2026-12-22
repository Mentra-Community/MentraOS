import ExpoModulesCore
import MSAL

public class MentraEntraAuthAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  // Intune's SDK needs its delegates before this returns.
  public func application(
    _ application: UIApplication,
    willFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    Intune.willFinishLaunching()
    return true
  }

  public func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    let sourceApplication = options[.sourceApplication] as? String
    return MSALPublicClientApplication.handleMSALResponse(url, sourceApplication: sourceApplication)
  }
}
