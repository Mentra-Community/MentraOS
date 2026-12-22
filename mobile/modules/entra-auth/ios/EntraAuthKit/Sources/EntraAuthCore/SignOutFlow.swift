import Foundation

/// Sign-out's order. Unlike Android's SDK, the iOS one needs the account's Microsoft tokens to unenroll it, so Intune
/// goes first and MSAL's sign-out follows. A failed account lookup never keeps MSAL from signing out.
enum SignOutFlow {
    static func run<Account>(
        currentAccount: () throws -> Account?,
        unenroll: (Account) -> Void,
        signOut: () throws -> Void,
        warn: (String, Error) -> Void
    ) throws {
        do {
            if let account = try currentAccount() { unenroll(account) }
        } catch {
            warn("account lookup failed before sign-out", error)
        }
        try signOut()
    }
}
