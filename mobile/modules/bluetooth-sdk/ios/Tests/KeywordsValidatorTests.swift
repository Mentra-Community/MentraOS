@testable import MentraBluetoothSDK
import XCTest

final class KeywordsValidatorTests: XCTestCase {
    private let symbols = KeywordsValidator.symbols("<blk> 0\nHH 1\nEY1 2\nM 3\nEH1 4\nN 5\nT 6\nR 7\nAH0 8\n")

    func testReadsSymbols() {
        XCTAssertEqual(symbols, ["<blk>", "HH", "EY1", "M", "EH1", "N", "T", "R", "AH0"])
    }

    func testAcceptsTheBuiltInForm() {
        XCTAssertNil(KeywordsValidator.problem("HH EY1 M EH1 N T R AH0 :3.2 #0.02 @HEY_MENTRA\n\nHH EY1 M EH1 N T R AH0\n", symbols: symbols))
    }

    func testRejectsAnUnknownToken() {
        let problem = KeywordsValidator.problem("HH EY1 M EH1 N T R AH0 :3.2\nHH EY M EH1 N T R AH0", symbols: symbols)
        XCTAssertEqual(problem?.hasPrefix("line 2:"), true)
    }

    func testRejectsMalformedNumbers() {
        XCTAssertNotNil(KeywordsValidator.problem("HH EY1 :3.2x", symbols: symbols))
        XCTAssertNotNil(KeywordsValidator.problem("HH EY1 #", symbols: symbols))
        XCTAssertNotNil(KeywordsValidator.problem("HH EY1 #NaN", symbols: symbols))
        XCTAssertNotNil(KeywordsValidator.problem("HH EY1 :Infinity", symbols: symbols))
    }

    func testRejectsLinesWithoutTokensAndEmptyFiles() {
        XCTAssertNotNil(KeywordsValidator.problem(":3.2 #0.02 @HEY_MENTRA", symbols: symbols))
        XCTAssertNotNil(KeywordsValidator.problem("HH EY1 @", symbols: symbols))
        XCTAssertNotNil(KeywordsValidator.problem("\n \n", symbols: symbols))
    }
}
