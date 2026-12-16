import Foundation

/// The wake-word detector's built-in thresholds, as Android's `WakeWordDetector` constants.
enum WakeWordDefaults {
    /// Detections this soon after the last one are ignored (the preset's; the tuning file can change it).
    static let detectionCooldownMs: Int64 = 250
    /// The Hey Mentra model's score that confirms a spotter proposal (`WakeWordSensitivity.normal`).
    static let verifyThreshold: Float = 0.99
    /// The score that confirms a proposal in quiet input: its peak over the last 1.5 s below `quietDb`.
    static let verifyThresholdQuiet: Float = 0.99
    static let quietDb: Float = -30
    /// Whether `InputGain` raises quiet input before both models.
    static let agc = false
    /// The verifier wakes without a proposal after `strongFrames` consecutive scores (80 ms each) this high.
    static let strongScore: Float = 0.995
    static let strongFrames = 4
    /// Over the app's own speech, whose echo the canceller removes, a proposal needs this many consecutive scores at
    /// its threshold, not one: the echo the wake word still hears scored one frame of 0.9986 in a 93 s story on a
    /// Galaxy S23, and "Hey Mentra" said over it ten.
    static let ownSpeechRun = 3
}

/// How easily "Hey Mentra" wakes: the `bluetooth.wake_word_sensitivity` store key (a preset) and three optional raw
/// overrides, which the host sets together from a miniapp's `mic.setWakeWordSensitivity`. The same presets as
/// Android's `WakeWordSensitivity`, measured there on 2026-12-14 (82 min of ordinary speech from a phone mic and the
/// Mentra Live glasses):
/// - `normal` (the default, and anything unknown): verify 0.99, verifier alone 0.995 x 4.
/// - `high`: the detector before that measurement: verify 0.8, verifier alone 0.995 x 4.
/// - `low`: one step harsher than normal: verify 0.99, verifier alone 0.998 x 4.
/// All three keep the 250 ms cooldown after a wake.
///
/// Overrides, each nil for the preset's value: `scoreKey` (the verifier-alone score, 0.90-0.999), `framesKey` (its
/// consecutive 80 ms frames, 2-8), `cooldownKey` (ms after a wake during which another is ignored, 0-5000).
enum WakeWordSensitivity {
    static let low = "low"
    static let normal = "normal"
    static let high = "high"
    static let storeKey = "wake_word_sensitivity"
    static let scoreKey = "wake_word_strong_score"
    static let framesKey = "wake_word_strong_frames"
    static let cooldownKey = "wake_word_cooldown_ms"

    static let minScore: Float = 0.90
    static let maxScore: Float = 0.999
    static let minFrames = 2
    static let maxFrames = 8
    static let maxCooldownMs: Int64 = 5000

    /// The thresholds of one setting.
    struct Thresholds: Equatable {
        var verify: Float
        var verifyQuiet: Float
        var strong: Float
        var strongFrames: Int
        var cooldownMs: Int64
    }

    /// `low`, `normal` or `high`; anything else (nil, a typo) is `normal`.
    static func normalize(_ value: Any?) -> String {
        switch (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case low: return low
        case high: return high
        default: return normal
        }
    }

    static func preset(_ level: Any?) -> Thresholds {
        switch normalize(level) {
        case high:
            return Thresholds(verify: 0.8, verifyQuiet: 0.8, strong: 0.995, strongFrames: 4,
                              cooldownMs: WakeWordDefaults.detectionCooldownMs)
        case low:
            return Thresholds(verify: 0.99, verifyQuiet: 0.99, strong: 0.998, strongFrames: 4,
                              cooldownMs: WakeWordDefaults.detectionCooldownMs)
        default:
            return Thresholds(verify: WakeWordDefaults.verifyThreshold, verifyQuiet: WakeWordDefaults.verifyThresholdQuiet,
                              strong: WakeWordDefaults.strongScore, strongFrames: WakeWordDefaults.strongFrames,
                              cooldownMs: WakeWordDefaults.detectionCooldownMs)
        }
    }

    /// A finite number from the store (which keeps JS numbers as NSNumber); nil for anything else, "" included.
    private static func number(_ value: Any?) -> Double? {
        guard let value, !(value is String), let number = value as? NSNumber else { return nil }
        let double = number.doubleValue
        return double.isFinite ? double : nil
    }

    /// `level`'s preset with each override that is a number put in its range; nil or anything else keeps the preset's.
    static func thresholds(_ level: Any?, score: Any? = nil, frames: Any? = nil, cooldownMs: Any? = nil) -> Thresholds {
        var t = preset(level)
        if let score = number(score) { t.strong = min(max(Float(score), minScore), maxScore) }
        if let frames = number(frames) { t.strongFrames = min(max(Int(frames.rounded()), minFrames), maxFrames) }
        if let cooldown = number(cooldownMs) { t.cooldownMs = min(max(Int64(cooldown.rounded()), 0), maxCooldownMs) }
        return t
    }

    /// The tuning a setting starts from, before the tuning file.
    static func tuning(_ t: Thresholds) -> WakeWordTuning {
        WakeWordTuning(verify: t.verify, verifyQuiet: t.verifyQuiet, strong: t.strong, strongFrames: t.strongFrames,
                       cooldownMs: t.cooldownMs)
    }

    static func tuning(_ level: Any?) -> WakeWordTuning {
        tuning(preset(level))
    }

    /// "normal", or "low strong=0.999 frames=6 cooldown=1000" with the overrides that differ from the preset.
    static func describe(_ level: Any?, _ t: Thresholds) -> String {
        let base = preset(level)
        var parts = [normalize(level)]
        if t.strong != base.strong { parts.append("strong=\(t.strong)") }
        if t.strongFrames != base.strongFrames { parts.append("frames=\(t.strongFrames)") }
        if t.cooldownMs != base.cooldownMs { parts.append("cooldown=\(t.cooldownMs)") }
        return parts.joined(separator: " ")
    }
}

/// The wake-word detector's thresholds: the sensitivity setting's, with measurement overrides from `wake_tuning.txt`
/// in the app's Documents directory, as Android's `WakeWordTuning` reads it from its external files directory. Absent
/// file: the setting's values. A change applies without restarting detection.
///
/// Lines (`#` starts a comment):
/// - `agc=on|off`, `agc_target=12000`, `agc_max_gain=8`: `InputGain`.
/// - `verify=0.99`: the verifier threshold; `verify_quiet=0.99` below `quiet_db=-30` (the input's peak over the last
///   1.5 s, before gain, in dBFS).
/// - `strong=0.995`, `strong_frames=4` (0: off): the verifier's own path.
/// - `cooldown_ms=250`: detections this soon after the last one are ignored.
/// - `dump=on`: write the input PCM (before gain, int16 little-endian, 16 kHz) to `wake_dump/<time>.pcm` beside the
///   file; detections and rejections log their sample position in it (`pos=`).
/// - `kw <keywords.txt line>`: replaces the keywords (one line each), e.g. `kw HH EY1 M EH1 N T R AH0 :4.0 #0.01 @HEY_MENTRA`.
struct WakeWordTuning: Equatable, CustomStringConvertible {
    static let file = "wake_tuning.txt"
    static let checkMs: Int64 = 2000

    var agc = WakeWordDefaults.agc
    var agcTarget = InputGain.defaultTargetPeak
    var agcMaxGain = InputGain.defaultMaxGain
    var verify = WakeWordDefaults.verifyThreshold
    var verifyQuiet = WakeWordDefaults.verifyThresholdQuiet
    var quietDb = WakeWordDefaults.quietDb
    var strong = WakeWordDefaults.strongScore
    var strongFrames = WakeWordDefaults.strongFrames
    var cooldownMs = WakeWordDefaults.detectionCooldownMs
    var dump = false
    var keywords: String?

    var description: String {
        "agc=\(agc) target=\(agcTarget) maxGain=\(agcMaxGain) verify=\(verify) verifyQuiet=\(verifyQuiet) " +
            "quietDb=\(quietDb) strong=\(strong) strongFrames=\(strongFrames) cooldownMs=\(cooldownMs) " +
            "dump=\(dump) keywords=\(keywords.map { String($0.components(separatedBy: "\n").count) } ?? "built-in")"
    }

    /// Where the file is read: the app's Documents directory.
    static func directory() -> URL? {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
    }

    /// The file's text, or nil when there is none.
    static func read() -> String? {
        guard let url = directory()?.appendingPathComponent(file) else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }

    /// `text`'s overrides on top of `base` (the sensitivity setting's values, `WakeWordSensitivity.tuning`).
    static func parse(_ text: String?, base: WakeWordTuning = WakeWordTuning()) -> WakeWordTuning {
        guard let text else { return base }
        var values = [String: String]()
        var keywords = [String]()
        for raw in text.components(separatedBy: "\n") {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("kw ") {
                keywords.append(String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces))
                continue
            }
            let line = (raw.components(separatedBy: "#").first ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            let pair = line.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
            let key = pair[0]
            if !key.isEmpty { values[key] = pair.count > 1 ? pair[1] : "" }
        }
        func f(_ key: String, _ fallback: Float) -> Float { values[key].flatMap { Float($0) } ?? fallback }
        func b(_ key: String, _ fallback: Bool) -> Bool {
            values[key].map { $0 == "on" || $0 == "true" || $0 == "1" } ?? fallback
        }
        return WakeWordTuning(
            agc: b("agc", base.agc),
            agcTarget: f("agc_target", base.agcTarget),
            agcMaxGain: f("agc_max_gain", base.agcMaxGain),
            verify: f("verify", base.verify),
            verifyQuiet: f("verify_quiet", base.verifyQuiet),
            quietDb: f("quiet_db", base.quietDb),
            strong: f("strong", base.strong),
            strongFrames: values["strong_frames"].flatMap { Int($0) } ?? base.strongFrames,
            cooldownMs: values["cooldown_ms"].flatMap { Int64($0) } ?? base.cooldownMs,
            dump: b("dump", false),
            keywords: keywords.isEmpty ? nil : keywords.joined(separator: "\n")
        )
    }
}
