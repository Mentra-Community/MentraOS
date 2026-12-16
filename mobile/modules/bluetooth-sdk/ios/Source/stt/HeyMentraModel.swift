import Foundation

/// The "Hey Mentra" verifier's three models on ONNX Runtime, from the SDK's `MentraWakeWord` resource bundle: a small
/// classifier trained for this one phrase (and against its near misses: "hey mentor", "hey mantra", "Mentra" alone,
/// ...) on top of openWakeWord's audio features. The same files and pipeline as Android's `HeyMentraModel`;
/// `HeyMentraFeatures` (utils/) streams audio through them.
///
/// Licences: `Resources/WakeWord/LICENSE-NOTICE.md` (openWakeWord's code and Google's speech_embedding are
/// Apache-2.0; `hey_mentra.onnx` was trained by Mentra on CC BY 4.0 TTS voices).
///
/// Not thread-safe: one worker queue owns an instance (WakeWordDetector's).
final class HeyMentraModel: HeyMentraModels {
    private static let bundleName = "MentraWakeWord"

    private final class Session {
        let handle: UnsafeMutableRawPointer
        var out: [Float]

        init(path: String, outputCapacity: Int) throws {
            var error = [CChar](repeating: 0, count: 512)
            guard let handle = mentra_ort_float_model_load(path, &error, error.count) else {
                throw HeyMentraModel.error("Could not load \((path as NSString).lastPathComponent): \(String(cString: error))")
            }
            self.handle = handle
            out = [Float](repeating: 0, count: outputCapacity)
        }

        deinit {
            mentra_ort_float_model_free(handle)
        }

        func run(_ data: [Float], shape: [Int64]) throws -> [Float] {
            var count = 0
            var error = [CChar](repeating: 0, count: 512)
            let capacity = out.count
            let result = data.withUnsafeBufferPointer { input in
                out.withUnsafeMutableBufferPointer { output in
                    mentra_ort_float_model_run(handle, input.baseAddress, input.count, shape, shape.count,
                                               output.baseAddress, capacity, &count, &error, error.count)
                }
            }
            if result != 0 { throw HeyMentraModel.error("Hey Mentra model failed: \(String(cString: error))") }
            return Array(out.prefix(count))
        }
    }

    private let mel: Session
    private let embeddingModel: Session
    private let head: Session

    convenience init() throws {
        guard let dir = Self.bundledDirectory() else {
            throw Self.error("The Hey Mentra model is not bundled")
        }
        try self.init(directory: dir)
    }

    /// The models in `dir` (`melspectrogram.onnx`, `embedding_model.onnx`, `hey_mentra.onnx`).
    init(directory dir: String) throws {
        func path(_ name: String) -> String { (dir as NSString).appendingPathComponent(name) }
        // 1760 samples give 8 mel rows of 32; the embedding is 96 values; the score is one.
        mel = try Session(path: path("melspectrogram.onnx"), outputCapacity: 64 * HeyMentraFeatures.melBins)
        embeddingModel = try Session(path: path("embedding_model.onnx"), outputCapacity: 4 * HeyMentraFeatures.embeddingSize)
        head = try Session(path: path("hey_mentra.onnx"), outputCapacity: 16)
    }

    func melspectrogram(_ samples: [Float]) throws -> [Float] {
        try mel.run(samples, shape: [1, Int64(samples.count)])
    }

    func embedding(_ melRows: [Float]) throws -> [Float] {
        try embeddingModel.run(melRows, shape: [1, Int64(HeyMentraFeatures.melWindow), Int64(HeyMentraFeatures.melBins), 1])
    }

    func score(_ features: [Float]) throws -> Float {
        let scores = try head.run(features, shape: [1, Int64(HeyMentraFeatures.featureCount), Int64(HeyMentraFeatures.embeddingSize)])
        guard let score = scores.first else { throw Self.error("Hey Mentra model gave no score") }
        return score
    }

    /// The directory holding the three models: the resource bundle's, or the app's own for a build without it.
    static func bundledDirectory() -> String? {
        for bundle in [Bundle(for: HeyMentraModel.self), Bundle.main] {
            if let url = bundle.url(forResource: bundleName, withExtension: "bundle"),
               let resources = Bundle(url: url),
               let path = resources.path(forResource: "hey_mentra", ofType: "onnx")
            {
                return (path as NSString).deletingLastPathComponent
            }
            if let path = bundle.path(forResource: "hey_mentra", ofType: "onnx") {
                return (path as NSString).deletingLastPathComponent
            }
        }
        return nil
    }

    fileprivate static func error(_ message: String) -> NSError {
        NSError(domain: "HeyMentraModel", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
