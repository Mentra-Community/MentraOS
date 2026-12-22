@testable import EntraAuthCore
import XCTest

final class SignOutFlowTests: XCTestCase {
    private struct Failure: Error {}
    private var events: [String] = []

    private func signOut(lookup: Result<String?, Error> = .success("bob"), signOutFails: Bool = false) throws {
        try SignOutFlow.run(
            currentAccount: { try lookup.get() },
            unenroll: { self.events.append("unenroll \($0)") },
            signOut: {
                self.events.append("msal sign-out")
                if signOutFails { throw Failure() }
            },
            warn: { message, _ in self.events.append("warn \(message)") }
        )
    }

    func testIntuneUnenrollsFirstWhileMsalStillHasTheAccountsTokens() throws {
        try signOut()
        XCTAssertEqual(events, ["unenroll bob", "msal sign-out"])
    }

    func testAFailedAccountLookupStillSignsOutOfMsal() throws {
        try signOut(lookup: .failure(Failure()))
        XCTAssertEqual(events, ["warn account lookup failed before sign-out", "msal sign-out"])
    }

    func testAFailedMsalSignOutIsReported() {
        XCTAssertThrowsError(try signOut(signOutFails: true))
    }

    func testWithNobodySignedInMsalStillSignsOut() throws {
        try signOut(lookup: .success(nil))
        XCTAssertEqual(events, ["msal sign-out"])
    }
}
