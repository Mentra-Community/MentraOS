import Foundation

/// Demand-driven "Hey Mentra" detection on the 16 kHz mono microphone PCM (phone or glasses microphone, whichever
/// DeviceManager is recording), the same two stages as Android's `WakeWordDetector`.
///
/// Stage 1 is sherpa-onnx's open-vocabulary keyword spotter, with the model from the Speech-page directory passed to
/// `configure` and its keywords.txt. It hears "Hey Mentra" well but also proposes "hey mantra", "hey mentor" and bits
/// of ordinary speech, and no threshold of its own separates them.
///
/// Stage 2 (`engineVerified`, the default) is the Hey Mentra model (`HeyMentraModel`, bundled in the SDK), a
/// classifier trained for this phrase and against its near misses. It scores the audio continuously; a proposal counts
/// only when one of its scores around it reaches the verify threshold (`WakeWordVerifier`). The verifier also wakes
/// alone when it is certain: `strongFrames` scores in a row of at least `strongScore`, but never on quiet input
/// (`strongRunIsQuiet`): in a silent room the verifier scored runs of 0.999 on the glasses microphone's noise, peaking
/// at -36 and -33 dBFS, where every "Hey Mentra" in the same log peaked between -5 and -14 dBFS. Either path counts one
/// utterance once. `engineClassic` is stage 1 alone (a developer setting).
///
/// The thresholds come from the wake-word sensitivity setting (`WakeWordSensitivity`: a preset, low, normal or high,
/// and optional raw overrides), re-read with `WakeWordTuning`'s file. Each wake logs one `WAKE_ACCEPT` line naming the
/// path that took it, its score and the setting, and the `detected` event's message carries `path=... score=...`.
/// A detection the spotter timed also says where the phrase began on the microphone timeline, the sample positions
/// `mic_pcm` buffers carry (`phraseStartPosition`, `PhraseStart`), so a consumer can keep the audio from just before it.
/// Detections are ignored while the app's own speech plays (`OwnSpeechPlayback`): the assistant saying "Mentra" must
/// not wake it. Speech the phone mic's echo canceller removes doesn't count, so the user can interrupt it; a detection
/// heard over it says so (`duringOwnSpeech`), since what the speech model transcribes around it is the user's voice
/// over the canceller's residual echo.
///
/// The models are loaded while detection is enabled and released when it is disabled.
final class WakeWordDetector {
    static let shared = WakeWordDetector()

    static let engineVerified = "verified"
    static let engineClassic = "classic"
    static let requiredModelFiles = ["encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx", "tokens.txt", "keywords.txt"]
    private static let phrase = "Hey Mentra"
    private static let sampleRate = 16000
    /// sherpa-onnx reports a keyword once more than this many blank frames follow its last token.
    static let trailingBlanks: Int64 = 1
    /// Own speech: ignore detections this long after it was last audible (reverb, Bluetooth output latency).
    private static let ownSpeechTailMs: Int64 = 400
    /// One hour of 16 kHz int16.
    private static let maxDumpBytes = 115_200_000

    /// The spotter and, when verifying, the Hey Mentra model. Worker queue only.
    final class Engine {
        let kind: String
        let modelDir: String
        var spotter: SherpaOnnxKeywordSpotterWrapper
        let verifier: WakeWordVerifier?
        /// The spotter's stream, counted from its creation (a spotter reset doesn't restart it), to place a keyword on
        /// it (`PhraseStart`). A new spotter starts them again.
        var samples: Int64 = 0
        var decodes: Int64 = 0
        var samplesAtFirstDecode: Int64 = 0
        var framesPerDecode: Int64?
        var timeline = PhraseStart.Timeline()

        /// Where on the microphone timeline a keyword with `tokenTimes`, reported after the latest decode, began.
        func phraseStart(_ tokenTimes: [Float]) -> Int64? {
            guard let frames = framesPerDecode,
                  let sample = PhraseStart.spotterSample(tokenTimes: tokenTimes, decodes: decodes, framesPerDecode: frames,
                                                         trailingBlanks: WakeWordDetector.trailingBlanks)
            else { return nil }
            return timeline.micPosition(sample)
        }

        func restartStream() {
            samples = 0
            decodes = 0
            samplesAtFirstDecode = 0
            framesPerDecode = nil
            timeline = PhraseStart.Timeline()
        }

        init(kind: String, modelDir: String, spotter: SherpaOnnxKeywordSpotterWrapper, verifier: WakeWordVerifier?) {
            self.kind = kind
            self.modelDir = modelDir
            self.spotter = spotter
            self.verifier = verifier
        }
    }

    private let lock = NSLock()
    private var modelDir: String?
    private var engineKind = WakeWordDetector.engineVerified
    private var loadError: String?

    // Worker queue only.
    private var lastDetection: Int64 = 0
    private let gain = InputGain()
    private var tuning = WakeWordTuning()
    private var tuningText: String?
    private var tuningChecked = false
    private var tuningCheckedAt: Int64 = 0
    private var sensitivity = WakeWordSensitivity.normal
    private var sensitivityThresholds = WakeWordSensitivity.preset(WakeWordSensitivity.normal)
    private var dump: FileHandle?
    private var dumpBytes = 0

    private lazy var worker: DemandDrivenAudioWorker<Engine> = DemandDrivenAudioWorker(
        queue: DispatchQueue(label: "com.mentra.wakeword.processor", qos: .userInitiated),
        makeProcessor: { [weak self] in self?.makeEngine() },
        processAt: { [weak self] engine, data, generation, position in
            self?.process(engine, data: data, generation: generation, position: position)
        }
    )

    private init() {
        _ = worker
    }

    /// Enable `engine` (nil: `engineVerified`) with the spotter model in `modelDir`, or disable and release the
    /// models. Enabling returns once the models are loaded and `ready` has been sent; it throws when the model is
    /// missing or fails to load, and sends no `ready` in that case.
    func configure(enabled: Bool, modelDir requestedDir: String?, engine requestedEngine: String? = nil) async throws {
        guard enabled else {
            setModel(dir: nil, kind: engineKind)
            worker.setActive(false)
            return
        }
        await Self.watchSensitivity()
        let kind = requestedEngine ?? Self.engineVerified
        guard kind == Self.engineVerified || kind == Self.engineClassic else {
            throw Self.error("Unknown wake-word engine \(kind)")
        }
        guard let dir = requestedDir, !dir.isEmpty else {
            throw Self.error("Wake-word model directory is required to enable detection")
        }
        let missing = Self.requiredModelFiles.filter {
            !FileManager.default.fileExists(atPath: (dir as NSString).appendingPathComponent($0))
        }
        guard missing.isEmpty else {
            throw Self.error("Wake-word model files are missing: \(missing.joined(separator: ", "))")
        }
        // sherpa-onnx exits the app on a keyword line it can't parse, so check it first.
        if let problem = KeywordsValidator.problem(Self.read(dir, "keywords.txt"), symbols: KeywordsValidator.symbols(Self.read(dir, "tokens.txt"))) {
            throw Self.error("Invalid keywords.txt: \(problem)")
        }

        if setModel(dir: dir, kind: kind) {
            // Load the new directory or engine even if detection was already on with another one.
            worker.setActive(false)
        }

        // The engine retries a failed load by enabling the same directory again.
        switch await worker.activateAndAwaitLoad() {
        case .loaded:
            // Send `ready` only for the detector that is still on; disabling in the meantime
            // invalidates the generation captured here.
            let sent = await worker.withCurrentProcessor { _, _ -> Bool in
                Self.emit("ready")
                return true
            }
            if sent != true {
                Bridge.log("WAKE_WORD: disabled before the model finished loading")
            }
        case .failed:
            throw Self.error(currentLoadError() ?? "Could not load the wake-word model")
        case .noDemand:
            break // Disabled while loading.
        }
    }

    /// `position`: where `pcm` begins on the microphone timeline (`mic_pcm`'s).
    func accept(_ pcm: Data, position: Int64? = nil) {
        worker.accept(pcm, position: position)
    }

    /// Whether the directory or engine changed; clears the last load error.
    @discardableResult
    private func setModel(dir: String?, kind: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let changed = modelDir != dir || engineKind != kind
        modelDir = dir
        engineKind = kind
        loadError = nil
        return changed
    }

    private func currentLoadError() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return loadError
    }

    private static func read(_ dir: String, _ name: String) -> String {
        (try? String(contentsOfFile: (dir as NSString).appendingPathComponent(name), encoding: .utf8)) ?? ""
    }

    /// Worker queue only.
    private func makeEngine() -> Engine? {
        lock.lock()
        let dir = modelDir
        let kind = engineKind
        lock.unlock()
        guard let dir else { return nil }
        closeDump()
        lastDetection = 0
        gain.reset()
        tuningCheckedAt = 0
        tuningChecked = false
        refreshTuning(nil)
        guard let spotter = makeSpotter(dir: dir) else { return nil }
        var verifier: WakeWordVerifier?
        if kind == Self.engineVerified {
            do {
                verifier = try WakeWordVerifier(features: HeyMentraFeatures(models: HeyMentraModel()))
            } catch {
                setLoadError("Could not load the Hey Mentra model: \(error.localizedDescription)")
                Bridge.log("WAKE_WORD: \(error.localizedDescription)")
                return nil
            }
        }
        Bridge.log("WAKE_WORD: model loaded from \(dir) (engine=\(kind)" +
            (verifier != nil ? ", verify >= \(tuning.verify), sensitivity=\(sensitivity))" : ")"))
        return Engine(kind: kind, modelDir: dir, spotter: spotter, verifier: verifier)
    }

    private func setLoadError(_ message: String) {
        lock.lock()
        loadError = message
        lock.unlock()
    }

    /// The spotter, with the tuning file's keywords when it has some. Worker queue only.
    private func makeSpotter(dir: String) -> SherpaOnnxKeywordSpotterWrapper? {
        let path = { (name: String) in (dir as NSString).appendingPathComponent(name) }
        guard Self.requiredModelFiles.allSatisfy({ FileManager.default.fileExists(atPath: path($0)) }) else {
            setLoadError("Wake-word model files are missing in \(dir)")
            Bridge.log("WAKE_WORD: model files are missing in \(dir)")
            return nil
        }
        var keywordsPath = path("keywords.txt")
        if let keywords = tuning.keywords {
            guard let overridePath = overrideKeywords(dir: dir, text: keywords) else { return nil }
            keywordsPath = overridePath
        }
        let transducer = sherpaOnnxOnlineTransducerModelConfig(
            encoder: path("encoder.int8.onnx"), decoder: path("decoder.onnx"), joiner: path("joiner.int8.onnx")
        )
        let model = sherpaOnnxOnlineModelConfig(tokens: path("tokens.txt"), transducer: transducer, numThreads: 1)
        // Android's spotter settings (sherpa-onnx's Kotlin defaults, 8 paths, 1 trailing blank), which the verifier's
        // thresholds were measured with.
        var config = sherpaOnnxKeywordSpotterConfig(featConfig: sherpaOnnxFeatureConfig(), modelConfig: model,
                                                    keywordsFile: keywordsPath, maxActivePaths: 8,
                                                    numTrailingBlanks: Int(Self.trailingBlanks),
                                                    keywordsScore: 1.5, keywordsThreshold: 0.25)
        guard let spotter = SherpaOnnxKeywordSpotterWrapper(config: &config) else {
            setLoadError("sherpa-onnx rejected the keyword spotter model in \(dir)")
            Bridge.log("WAKE_WORD: sherpa-onnx rejected the keyword spotter model in \(dir)")
            return nil
        }
        return spotter
    }

    /// A keywords.txt with `text`, after checking it the way the built-in one is checked; nil when it is invalid.
    private func overrideKeywords(dir: String, text: String) -> String? {
        if let problem = KeywordsValidator.problem(text, symbols: KeywordsValidator.symbols(Self.read(dir, "tokens.txt"))) {
            Bridge.log("WAKE_WORD: tuning keywords rejected: \(problem)")
            return nil
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("wake_keywords_tuning.txt")
        do {
            try (text + "\n").write(to: url, atomically: true, encoding: .utf8)
            return url.path
        } catch {
            Bridge.log("WAKE_WORD: could not write the tuning keywords: \(error.localizedDescription)")
            return nil
        }
    }

    /// Worker queue only.
    private func process(_ engine: Engine, data: Data, generation: UInt64, position: Int64?) {
        guard data.count >= 2 else { return }
        refreshTuning(engine)
        writeDump(data)
        var pcm: [Float] = data.withUnsafeBytes { bytes in
            (0 ..< (bytes.count / 2)).map { i in
                let bits = UInt16(bytes[i * 2]) | UInt16(bytes[i * 2 + 1]) << 8
                return Float(Int16(bitPattern: bits))
            }
        }
        gain.targetPeak = tuning.agcTarget
        gain.maxGain = tuning.agcMaxGain
        gain.process(&pcm, enabled: tuning.agc)
        do {
            // The verifier takes int16-valued floats, as openWakeWord's feature models were trained on; sherpa [-1, 1).
            if let verifier = engine.verifier {
                verifier.strongScore = tuning.strong
                verifier.strongFrames = tuning.strongFrames
                try verifier.accept(pcm)
            }
        } catch {
            Bridge.log("WAKE_WORD: Hey Mentra model failed: \(error.localizedDescription)")
            // As on Android, detection stops; enabling it again reloads the models.
            if worker.isCurrent(generation) {
                worker.setActive(false)
                Self.emit("error", message: error.localizedDescription)
            }
            return
        }
        let spotter = engine.spotter
        engine.timeline.add(streamStart: engine.samples, micPosition: position, length: Int64(pcm.count))
        spotter.acceptWaveform(samples: pcm.map { $0 / 32768 }, sampleRate: Self.sampleRate)
        engine.samples += Int64(pcm.count)
        while spotter.isReady() {
            spotter.decode()
            engine.decodes += 1
            if engine.decodes == 1 { engine.samplesAtFirstDecode = engine.samples }
            if engine.framesPerDecode == nil {
                engine.framesPerDecode = PhraseStart.framesPerDecode(samplesAtFirstDecode: engine.samplesAtFirstDecode,
                                                                     samples: engine.samples, decodes: engine.decodes)
            }
            let result = spotter.getResult()
            guard !result.keyword.isEmpty else { continue }
            let tokenTimes = result.timestamps
            spotter.reset()
            let phraseStart = engine.phraseStart(tokenTimes)
            // The newest audio the detector has, and how long before it the phrase began.
            let heard = position.map { $0 + Int64(pcm.count) }
            let began = phraseStart.flatMap { start in heard.map { "\(($0 - start) / 16)ms" } } ?? "unknown"
            let peakDb = gain.recentPeakDb()
            let detail = "keyword=\(result.keyword) tokens=\(result.tokens.joined(separator: " ")) " +
                "tokenTimes=\(tokenTimes.map { String(format: "%.2f", $0) }.joined(separator: ",")) " +
                "peak=\(String(format: "%.1f", peakDb))dBFS gain=\(String(format: "%.2f", gain.currentGain)) " +
                "pos=\(engine.verifier?.samples ?? 0) phraseStart=\(phraseStart.map(String.init) ?? "unknown") " +
                "began=\(began) before mic=\(heard.map(String.init) ?? "unknown")"
            if let verifier = engine.verifier {
                verifier.pending.append(.init(position: verifier.samples, detail: detail, generation: generation, peakDb: peakDb,
                                              phraseStart: phraseStart))
            } else {
                detected(generation, detail: "engine=classic \(detail)", path: "spotter", score: "none", value: nil,
                         phraseStart: phraseStart)
            }
        }
        guard let verifier = engine.verifier else { return }
        // Over the app's own speech the wake word hears what of its echo the canceller's linear filter leaves.
        let run = PhoneEchoCanceller.shared.removesEcho ? WakeWordDefaults.ownSpeechRun : 1
        for decision in verifier.resolve(run: run, threshold: { $0.peakDb < self.tuning.quietDb ? self.tuning.verifyQuiet : self.tuning.verify }) {
            switch decision {
            case let .accepted(proposal, score):
                detected(proposal.generation, detail: "engine=verified score=\(String(format: "%.3f", score)) \(proposal.detail)",
                         path: "spotter+verifier", score: String(format: "%.3f", score), value: score,
                         phraseStart: proposal.phraseStart)
            case let .sameUtterance(proposal, score):
                Bridge.log("WAKE_WORD: same utterance (already detected) score=\(String(format: "%.3f", score)) \(proposal.detail)")
            case let .rejected(proposal, score):
                let shown = score.map { String(format: "%.3f", $0) } ?? "none"
                Bridge.log("WAKE_WORD: rejected by verifier score=\(shown) \(proposal.detail) ts=\(OwnSpeechPlayback.nowMs())")
            }
        }
        let recentPeakDb = gain.recentPeakDb()
        if let strong = verifier.resolveStrong(peakDb: recentPeakDb, quietDb: tuning.quietDb) {
            let min = String(format: "%.3f", strong.min)
            let peak = String(format: "%.1f", recentPeakDb)
            if strong.quiet {
                Bridge.log("WAKE_REJECT layer=host path=verifier-alone reason=quiet " +
                    "score>=\(min) x\(verifier.strongFrames) peak=\(peak)dBFS quietDb=\(String(format: "%.1f", tuning.quietDb)) pos=\(strong.position) " +
                    "ts=\(OwnSpeechPlayback.nowMs())")
            } else {
                detected(generation,
                         detail: "engine=strong score>=\(min) x\(verifier.strongFrames) peak=\(peak)dBFS pos=\(strong.position)",
                         path: "verifier-alone", score: "\(min)x\(verifier.strongFrames)", value: strong.min, phraseStart: nil)
            }
        }
    }

    /// Re-read the sensitivity setting and the tuning file at most every `WakeWordTuning.checkMs`; reload the spotter
    /// for new keywords. Worker queue only.
    private func refreshTuning(_ engine: Engine?) {
        let now = OwnSpeechPlayback.nowMs()
        if tuningChecked, now - tuningCheckedAt < WakeWordTuning.checkMs { return }
        tuningCheckedAt = now
        let text = WakeWordTuning.read()
        let (level, thresholds) = readSensitivity()
        if tuningChecked, text == tuningText, thresholds == sensitivityThresholds { return }
        tuningChecked = true
        tuningText = text
        sensitivity = WakeWordSensitivity.describe(level, thresholds)
        sensitivityThresholds = thresholds
        let previous = tuning
        tuning = WakeWordTuning.parse(text, base: WakeWordSensitivity.tuning(thresholds))
        Bridge.log("WAKE_WORD: tuning sensitivity=\(sensitivity)\(text == nil ? "" : " + " + WakeWordTuning.file): \(tuning)")
        if !tuning.dump { closeDump() }
        guard let engine, tuning.keywords != previous.keywords else { return }
        if let spotter = makeSpotter(dir: engine.modelDir) {
            engine.spotter = spotter
            engine.restartStream()
            engine.verifier?.reset()
            // Positions restart with the new spotter; so does the dump.
            closeDump()
        } else {
            tuning.keywords = previous.keywords
        }
    }

    /// The preset and its overrides, as the store last had them (`WakeWordSensitivity`'s keys).
    private func readSensitivity() -> (String, WakeWordSensitivity.Thresholds) {
        Self.storedSensitivityLock.lock()
        let stored = Self.storedSensitivity
        Self.storedSensitivityLock.unlock()
        let level = WakeWordSensitivity.normalize(stored[WakeWordSensitivity.storeKey])
        return (level, WakeWordSensitivity.thresholds(
            level,
            score: stored[WakeWordSensitivity.scoreKey],
            frames: stored[WakeWordSensitivity.framesKey],
            cooldownMs: stored[WakeWordSensitivity.cooldownKey]
        ))
    }

    private static let sensitivityKeys = [
        WakeWordSensitivity.storeKey, WakeWordSensitivity.scoreKey, WakeWordSensitivity.framesKey,
        WakeWordSensitivity.cooldownKey,
    ]
    /// The store belongs to the main actor and the detector runs on the audio thread: a copy of the sensitivity keys,
    /// kept by a store listener.
    private nonisolated(unsafe) static var storedSensitivity: [String: Any] = [:]
    private static let storedSensitivityLock = NSLock()
    @MainActor private static var watchingSensitivity = false

    /// Copy the sensitivity keys now and whenever the store changes one of them (or removes one, which sends the
    /// category's whole snapshot).
    @MainActor
    private static func watchSensitivity() {
        guard !watchingSensitivity else { return }
        watchingSensitivity = true
        let copy = {
            var values: [String: Any] = [:]
            for key in sensitivityKeys {
                if let value = DeviceStore.shared.get("bluetooth", key) { values[key] = value }
            }
            storedSensitivityLock.lock()
            storedSensitivity = values
            storedSensitivityLock.unlock()
        }
        copy()
        _ = DeviceStore.shared.store.addListener { category, changes in
            guard category == ObservableStore.bluetoothCategory,
                  changes.count > 1 || sensitivityKeys.contains(where: { changes[$0] != nil }) else { return }
            copy()
        }
    }

    private func writeDump(_ pcm: Data) {
        guard tuning.dump else { return }
        if dump == nil {
            guard let dir = WakeWordTuning.directory()?.appendingPathComponent("wake_dump") else { return }
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let url = dir.appendingPathComponent("\(OwnSpeechPlayback.nowMs()).pcm")
            _ = FileManager.default.createFile(atPath: url.path, contents: nil)
            guard let handle = try? FileHandle(forWritingTo: url) else {
                Bridge.log("WAKE_WORD: dump failed: could not open \(url.path)")
                return
            }
            // Positions in WAKE_WORD lines count samples from enable; the dump starts here.
            Bridge.log("WAKE_WORD: dump \(url.path)")
            dump = handle
            dumpBytes = 0
        }
        guard dumpBytes <= Self.maxDumpBytes else { return }
        dump?.write(pcm)
        dumpBytes += pcm.count
    }

    private func closeDump() {
        try? dump?.close()
        dump = nil
    }

    /// `path`: which stage accepted it (spotter+verifier, verifier-alone, spotter); `score`: the verifier's, as shown and
    /// as a number (`value`, nil when the verifier didn't score it); `phraseStart`: where the phrase began on the
    /// microphone timeline, when the spotter timed it (`PhraseStart`; not on the verifier-alone path).
    private func detected(_ generation: UInt64, detail: String, path: String, score: String, value: Float?,
                          phraseStart: Int64?) {
        let now = OwnSpeechPlayback.nowMs()
        guard worker.isCurrent(generation) else { return }
        if OwnSpeechPlayback.audible(tailMs: Self.ownSpeechTailMs, now: now) {
            Bridge.log("WAKE_WORD: suppressed (own speech playing) \(detail) ts=\(now)")
        } else if now - lastDetection < tuning.cooldownMs {
            Bridge.log("WAKE_WORD: suppressed (cooldown) \(detail) ts=\(now)")
        } else {
            lastDetection = now
            // Heard over the app's own speech, whose echo the canceller removes (otherwise it'd be suppressed above).
            let duringOwnSpeech = PhoneEchoCanceller.shared.removesEcho
            Bridge.log("WAKE_WORD: detected \(detail) ts=\(now)")
            Bridge.log("WAKE_ACCEPT layer=host path=\(path) score=\(score) sensitivity=\(sensitivity) "
                + "ownSpeech=\(duringOwnSpeech ? "removed" : "none") ts=\(now)")
            Bridge.sendTypedMessage("wake_word", body: WakeWordEvents.body(
                kind: "detected", phrase: Self.phrase, timestamp: Date().timeIntervalSince1970 * 1000,
                message: "path=\(path) score=\(score) sensitivity=\(sensitivity.replacingOccurrences(of: " ", with: ","))",
                path: path, score: value, duringOwnSpeech: duringOwnSpeech, phraseStartPosition: phraseStart
            ))
        }
    }

    private static func error(_ message: String) -> NSError {
        NSError(domain: "WakeWordDetector", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private static func emit(_ kind: String, message: String? = nil) {
        Bridge.sendTypedMessage("wake_word", body: WakeWordEvents.body(
            kind: kind, phrase: phrase, timestamp: Date().timeIntervalSince1970 * 1000, message: message
        ))
    }
}
