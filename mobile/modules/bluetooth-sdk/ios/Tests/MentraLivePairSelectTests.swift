@testable import MentraBluetoothSDK
import XCTest

@MainActor
private final class PairSelectLive: MentraLive {
    var json: [[String: Any]] = []

    override func sendJson(_ jsonOriginal: [String: Any], wakeUp: Bool, requireAck: Bool) {
        json.append(jsonOriginal)
    }
}

@MainActor
private final class PairSelectLive2: MentraLive2 {
    var json: [[String: Any]] = []
    var messages: [(String, MessageType)] = []

    override func sendJson(_ jsonOriginal: [String: Any], wakeUp: Bool, requireAck: Bool) {
        json.append(jsonOriginal)
    }

    override func sendLive2(_ to: String, _ type: MessageType, _ body: [String: Any]) -> Bool {
        messages.append((to, type))
        return true
    }
}

/// Each Mentra Live model selects the glasses for pairing in its own way, and the advertised model
/// picks the manager, whatever glasses were connected last.
@MainActor
final class MentraLivePairSelectTests: XCTestCase {
    func testMentraLiveSelectsWithItsJsonPairSelect() {
        let live = PairSelectLive()
        defer { live.cleanup() }

        live.sendPairSelect()

        XCTAssertEqual(live.json.map { $0["type"] as? String }, ["pair_select"])
    }

    /// The BES takes `pair` only on the message channel: a JSON pair_select on GATT is never read.
    func testMentraLive2SelectsWithPairToTheBes() {
        let live = PairSelectLive2()
        defer { live.cleanup() }

        live.sendPairSelect()

        XCTAssertEqual(live.messages.map(\.0), [Nodes.bes])
        XCTAssertEqual(live.messages.map(\.1), [.pair])
        XCTAssertTrue(live.json.isEmpty)
    }

    func testTheAdvertisedModelPicksTheManagerWhateverWasConnectedLast() {
        let manager = DeviceManager.shared
        let previous = manager.sgc
        let previousModel = DeviceStore.shared.get("glasses", "deviceModel")
        defer {
            manager.sgc?.cleanup()
            manager.sgc = previous
            DeviceStore.shared.set("glasses", "deviceModel", previousModel ?? "")
        }
        manager.sgc = nil

        for modelId in [MentraLivePairingAdvertisement.modelIdLive, MentraLivePairingAdvertisement.modelIdLive2,
                        MentraLivePairingAdvertisement.modelIdLive]
        {
            let model = try! XCTUnwrap(MentraLiveAdvertisement.modelForAdvertisement(modelId: modelId, name: "Mentra_Live_03BE"))
            manager.initSGC(model)
            XCTAssertEqual(manager.sgc?.type, model)
            XCTAssertEqual(manager.sgc is MentraLive2, model == DeviceTypes.LIVE_2)
            XCTAssertEqual(DeviceStore.shared.get("glasses", "deviceModel") as? String, model)
        }
    }
}
