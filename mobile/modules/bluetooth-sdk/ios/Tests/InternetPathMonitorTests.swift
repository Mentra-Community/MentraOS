import Foundation
@testable import MentraBluetoothSDK
import XCTest

final class InternetPathMonitorTests: XCTestCase {
    private let cellular = InternetPathSummary(satisfied: true, primary: "cellular", available: ["cellular"], expensive: true, constrained: false)
    /// The glasses' hotspot joined: Wi-Fi appears, but carries no internet, so cellular stays primary.
    private let cellularWithHotspot = InternetPathSummary(
        satisfied: true, primary: "cellular", available: ["wifi", "cellular"], expensive: true, constrained: false
    )
    private let offline = InternetPathSummary(satisfied: false, primary: "none", available: [], expensive: false, constrained: false)
    private let wifi = InternetPathSummary(satisfied: true, primary: "wifi", available: ["wifi", "cellular"], expensive: false, constrained: false)

    private final class Changes: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [(InternetPathSummary, InternetPathSummary, Int)] = []
        func append(_ item: (InternetPathSummary, InternetPathSummary, Int)) {
            lock.lock()
            items.append(item)
            lock.unlock()
        }

        var all: [(InternetPathSummary, InternetPathSummary, Int)] {
            lock.lock()
            defer { lock.unlock() }
            return items
        }
    }

    private func makeMonitor(_ changes: Changes) -> InternetPathMonitor {
        InternetPathMonitor(debounce: 0.05) { changes.append(($0, $1, $2)) }
    }

    private func observe(_ monitor: InternetPathMonitor, _ summaries: InternetPathSummary...) {
        monitor.queue.sync { summaries.forEach { monitor.observe($0) } }
    }

    /// Long enough for the debounce to settle, then a hop through the queue so it has run.
    private func settle(_ monitor: InternetPathMonitor) {
        Thread.sleep(forTimeInterval: 0.2)
        monitor.queue.sync {}
    }

    func testSummaryDescribesThePathWithoutRepeats() {
        XCTAssertEqual(cellularWithHotspot.available, ["cellular", "wifi"])
        XCTAssertEqual(
            cellularWithHotspot.description,
            "satisfied primary=cellular available=cellular,wifi expensive=true constrained=false"
        )
        XCTAssertEqual(offline.description, "unsatisfied primary=none available=none expensive=false constrained=false")
    }

    func testTheFirstPathIsTheBaselineAndRepeatsAreIgnored() {
        let changes = Changes()
        let monitor = makeMonitor(changes)
        observe(monitor, cellular, cellular, cellular)
        settle(monitor)
        XCTAssertTrue(changes.all.isEmpty)
    }

    func testABurstSettlesIntoOneChange() {
        let changes = Changes()
        let monitor = makeMonitor(changes)
        observe(monitor, cellular, offline, cellularWithHotspot)
        settle(monitor)
        XCTAssertEqual(changes.all.count, 1)
        XCTAssertEqual(changes.all.first?.0, cellular)
        XCTAssertEqual(changes.all.first?.1, cellularWithHotspot)
        XCTAssertEqual(changes.all.first?.2, 2)
    }

    /// Internet dropped and came back on the same interfaces: connections opened before the drop
    /// may be dead, so this is still a change.
    func testABlipThatEndsWhereItStartedStillCounts() {
        let changes = Changes()
        let monitor = makeMonitor(changes)
        observe(monitor, cellular, offline, cellular)
        settle(monitor)
        XCTAssertEqual(changes.all.count, 1)
        XCTAssertEqual(changes.all.first?.0, cellular)
        XCTAssertEqual(changes.all.first?.1, cellular)
    }

    func testEachSettledChangeIsReportedFromTheLastOne() {
        let changes = Changes()
        let monitor = makeMonitor(changes)
        observe(monitor, cellular, wifi)
        settle(monitor)
        observe(monitor, cellular)
        settle(monitor)
        XCTAssertEqual(changes.all.count, 2)
        XCTAssertEqual(changes.all.last?.0, wifi)
        XCTAssertEqual(changes.all.last?.1, cellular)
    }

    func testCostFlagsAloneAreAChange() {
        let changes = Changes()
        let monitor = makeMonitor(changes)
        var constrained = wifi
        constrained.constrained = true
        observe(monitor, wifi, constrained)
        settle(monitor)
        XCTAssertEqual(changes.all.count, 1)
    }
}
