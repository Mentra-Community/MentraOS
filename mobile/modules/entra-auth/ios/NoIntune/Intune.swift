import MSAL

/// A build without Microsoft's Intune App SDK (`Intune/` has it): nothing is ever managed.
enum Intune {
    static let available = false

    static func willFinishLaunching() {}

    static func register(_: MSALAccount, configuration _: EntraConfiguration) {}

    static func unenroll(_: MSALAccount) {}

    static func enrollment(_: MSALAccount) -> String? { nil }

    static func isManaged(_: MSALAccount) -> Bool { false }

    static func isSaveToPhotoLibraryAllowed() -> Bool { true }

    static func isOpenFromAllowed(_: String) -> Bool { true }

    static func showSharingBlockedMessage() {}

    static func remediate(
        _: NSError, configuration _: EntraConfiguration, silent _: Bool, done _: @escaping (String?) -> Void
    ) -> Bool { false }
}
