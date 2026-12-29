import Foundation

/// The on-phone sentence-embedding model behind miniapp intents (`transcription.onIntent`): loaded while the Engine
/// has an intent to score, released after. It turns token ids into the model's last hidden state; the Engine
/// tokenizes, pools and scores.
actor TextEmbedder {
    static let shared = TextEmbedder()

    private var embedder: UnsafeMutableRawPointer?
    private var loadedPath: String?

    func load(path: String) throws {
        if loadedPath == path, embedder != nil { return }
        unload()
        var error = [CChar](repeating: 0, count: 512)
        guard let loaded = mentra_text_embedder_load(path, &error, error.count) else {
            throw NSError(domain: "TextEmbedder", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Text embedder load failed: \(String(cString: error))",
            ])
        }
        embedder = loaded
        loadedPath = path
    }

    func unload() {
        mentra_text_embedder_free(embedder)
        embedder = nil
        loadedPath = nil
    }

    /// `ids.count` rows of the model's width, flattened.
    func hiddenState(ids: [Int]) throws -> [Float] {
        guard let embedder else {
            throw NSError(domain: "TextEmbedder", code: 2, userInfo: [NSLocalizedDescriptionKey: "Text embedder is not loaded"])
        }
        let tokens = ids.map(Int64.init)
        var out = [Float](repeating: 0, count: tokens.count * 1024)
        var width = 0
        var error = [CChar](repeating: 0, count: 512)
        let result = mentra_text_embedder_run(embedder, tokens, tokens.count, &out, out.count, &width, &error, error.count)
        if result != 0 {
            throw NSError(domain: "TextEmbedder", code: 3, userInfo: [
                NSLocalizedDescriptionKey: "Text embedder failed: \(String(cString: error))",
            ])
        }
        return Array(out.prefix(tokens.count * width))
    }
}
