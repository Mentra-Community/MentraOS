import Foundation

/// Checks a keywords.txt against the model's tokens.txt before sherpa-onnx sees it, as Android's
/// `KeywordsValidator` does.
///
/// sherpa-onnx does not report a bad keyword line as an error: an unknown token makes the spotter's
/// constructor call `exit()`, and a malformed `:boost` or `#threshold` throws from `std::stof`. Either way
/// the whole app dies, and the `wake_word_keywords` developer setting that caused it survives the restart.
/// Each line is tokens of the model, then optional `:<boost>`, `#<threshold>` and `@<label>`, as sherpa
/// parses it. It lives outside `stt/` so the SwiftPM tests can reach it.
enum KeywordsValidator {
    /// The symbols of a tokens.txt (`<symbol> <id>` per line).
    static func symbols(_ tokensTxt: String) -> Set<String> {
        var symbols = Set<String>()
        for line in tokensTxt.split(whereSeparator: \.isNewline) {
            if let first = line.split(whereSeparator: \.isWhitespace).first {
                symbols.insert(String(first))
            }
        }
        return symbols
    }

    /// Nil when every line is valid, else what is wrong with the first bad line.
    static func problem(_ keywordsTxt: String, symbols: Set<String>) -> String? {
        var count = 0
        for (index, raw) in keywordsTxt.components(separatedBy: "\n").enumerated() {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            count += 1
            var tokens = 0
            for word in line.split(whereSeparator: \.isWhitespace).map(String.init) {
                if symbols.contains(word) {
                    tokens += 1
                    continue
                }
                let bad: Bool
                switch word.first {
                case ":", "#":
                    bad = Float(word.dropFirst()).map { !$0.isFinite } ?? true
                case "@":
                    bad = word.count == 1
                default:
                    bad = true
                }
                if bad {
                    return "line \(index + 1): \"\(word)\" is not a token of this model nor a valid :boost, #threshold or @label"
                }
            }
            if tokens == 0 { return "line \(index + 1) has no tokens" }
        }
        return count == 0 ? "no keywords" : nil
    }
}
