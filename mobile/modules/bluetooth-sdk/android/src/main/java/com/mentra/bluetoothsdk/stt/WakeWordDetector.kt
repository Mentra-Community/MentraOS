package com.mentra.bluetoothsdk.stt

import com.k2fsa.sherpa.onnx.KeywordSpotter
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineStream
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.utils.audio.OwnSpeechPlayback
import com.mentra.bluetoothsdk.utils.audio.PhoneEchoCanceller
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.atomic.AtomicLong

/**
 * Demand-driven "Hey Mentra" detection on the 16 kHz mono microphone PCM (phone or glasses microphone, whichever
 * DeviceManager is recording).
 *
 * Stage 1 is sherpa-onnx's open-vocabulary keyword spotter, with the model from the directory the host passes when
 * enabling (the Speech-page download) and its keywords.txt. It hears "Hey Mentra" well but also proposes "hey
 * mantra", "hey mentor" and bits of ordinary speech, and no threshold of its own separates them.
 *
 * Stage 2 ([ENGINE_VERIFIED], the default on Android) is [HeyMentraModel], a classifier trained for this phrase and
 * against its near misses, shipped in the SDK's assets. It scores the audio continuously; a proposal counts only when
 * one of its scores from [VERIFY_BEFORE_SAMPLES] before to [VERIFY_AFTER_SAMPLES] after it reaches
 * [VERIFY_THRESHOLD]. Alone it fires on too much ordinary speech; the two disagree on different things. On the eval
 * set (scratchpad/wake/eval) the pair keeps the spotter's hits and drops its false wakes in long reads from 7-11 an
 * hour to none. [ENGINE_CLASSIC] is stage 1 alone (iOS, and a developer setting).
 *
 * The verifier also wakes alone when it is certain: [STRONG_FRAMES] scores in a row of at least [STRONG_SCORE]. On
 * audio recorded from the Mentra Live microphone (scratchpad/show/wake2) the spotter missed 6 of 20 normal-level
 * "Hey Mentra"s that the verifier scored near 1.0; this path recovers 2 of them and added no false wake in 73 min of
 * long reads and podcast speech. Either path counts one utterance once ([SAME_UTTERANCE_SAMPLES]). It never wakes on
 * quiet input ([strongRunIsQuiet]): in a silent room the verifier scored runs of 0.999 on the glasses microphone's
 * noise, peaking at -36 and -33 dBFS, where every "Hey Mentra" in the same log peaked between -5 and -14 dBFS.
 *
 * The thresholds come from the wake-word sensitivity setting ([WakeWordSensitivity]: a preset, low, normal or high,
 * and optional raw overrides), re-read with [WakeWordTuning]'s file. Each wake logs one `WAKE_ACCEPT` line naming the
 * path that took it, its score and the setting, and the `detected` event's message carries `path=... score=...`.
 * A detection the spotter timed also says where the phrase began on the microphone timeline, the sample positions
 * `mic_pcm` buffers carry (`phraseStartPosition`, [PhraseStart]), so a consumer can keep the audio from just before it.
 *
 * Either way detections are ignored while the app's own speech plays ([OwnSpeechPlayback]): the assistant saying
 * "Mentra" must not wake it. Speech the phone mic's echo canceller removes doesn't count, so the user can
 * interrupt it; a detection heard over it says so (`duringOwnSpeech`), since what the speech model transcribes
 * around it is the user's voice over the canceller's residual echo.
 *
 * One worker thread owns the engine: it loads, runs and releases it. Control tasks are never dropped; when the worker
 * falls behind only audio frames are dropped, so a caller waiting on [configure] always gets an answer.
 */
internal object WakeWordDetector {
    const val PHRASE = "Hey Mentra"
    const val ENGINE_VERIFIED = "verified"
    const val ENGINE_CLASSIC = "classic"
    private const val SAMPLE_RATE = 16000
    private const val AUDIO_CAPACITY = 100
    /** Detections this soon after the last one are ignored (the preset's; [WakeWordTuning.cooldownMs] can change it). */
    const val DETECTION_COOLDOWN_MS = 250L

    /**
     * [HeyMentraModel] score that confirms a proposal ([WakeWordSensitivity.NORMAL]). 0.8 until 2026-12-14; every false
     * wake measured then passed through this path, and 0.99 lost no "Hey Mentra" ([WakeWordSensitivity]).
     */
    const val VERIFY_THRESHOLD = 0.99f

    /**
     * The score that confirms a proposal in quiet input: its peak over the last 1.5 s below [QUIET_DB]. Below it the
     * verifier never wakes alone ([strongRunIsQuiet]).
     */
    const val VERIFY_THRESHOLD_QUIET = 0.99f
    const val QUIET_DB = -30f

    /** Whether [InputGain] raises quiet input before both models. */
    const val AGC_DEFAULT = false

    /** The verifier wakes without a proposal after [STRONG_FRAMES] consecutive scores (80 ms each) this high. */
    const val STRONG_SCORE = 0.995f
    const val STRONG_FRAMES = 4

    /**
     * Over the app's own speech, whose echo the canceller removes, a proposal needs this many consecutive scores at its
     * threshold, not one: the echo the wake word still hears scored one frame of 0.9986 in a 93 s story on a Galaxy
     * S23, and "Hey Mentra" said over it ten.
     */
    const val OWN_SPEECH_RUN = 3

    /** sherpa-onnx reports a keyword once more than this many blank frames follow its last token. */
    private const val TRAILING_BLANKS = 1

    /** Detections this close (1.5 s) to the previous one are the same utterance heard by the other path. */
    private const val SAME_UTTERANCE_SAMPLES = 24000L

    /** Scores that count for a proposal: those ending from 0.6 s before it to 0.48 s after it. */
    private const val VERIFY_BEFORE_SAMPLES = 9600L
    private const val VERIFY_AFTER_SAMPLES = 7680L

    /** Own speech: ignore detections this long after it was last audible (reverb, Bluetooth output latency). */
    private const val OWN_SPEECH_TAIL_MS = 400L

    /** One hour of 16 kHz int16. */
    private const val MAX_DUMP_BYTES = 115_200_000L

    /** Files the model directory must contain. */
    val MODEL_FILES =
        listOf("encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx", "tokens.txt", "keywords.txt")

    private sealed class Task {
        /** [position]: where [pcm] begins on the microphone timeline (null: not known). */
        class Audio(val pcm: ByteArray, val generation: Long, val position: Long?) : Task()
        class Control(val action: () -> Unit) : Task()
    }

    private val queue = BoundedAudioQueue<Task>(AUDIO_CAPACITY) { it is Task.Audio }
    private val generation = AtomicLong(0)
    @Volatile private var active = false
    @Volatile private var workerThread: Thread? = null

    // Accessed only on the worker thread, including release.
    private var engine: Engine? = null
    private var lastDetection = 0L
    private val gain = InputGain()
    private var tuning = WakeWordTuning()
    private var tuningText: String? = null
    private var sensitivity = WakeWordSensitivity.NORMAL
    private var tuningCheckedAt = 0L
    private var dump: java.io.OutputStream? = null
    private var dumpBytes = 0L

    /**
     * sherpa-onnx's spotter and its stream, and the second stage when verifying. The stream's samples and decodes are
     * counted from its creation (a spotter reset doesn't restart them), to place a keyword on it ([PhraseStart]).
     */
    private class Engine(val key: String, var spotter: KeywordSpotter, var stream: OnlineStream, val verifier: Verifier?) {
        var samples = 0L
        var decodes = 0L
        var samplesAtFirstDecode = 0L
        var framesPerDecode: Int? = null
        val timeline = PhraseStart.Timeline()

        /** Where on the microphone timeline a keyword with [tokenTimes], reported after the latest decode, began. */
        fun phraseStart(tokenTimes: FloatArray): Long? {
            val frames = framesPerDecode ?: return null
            val sample = PhraseStart.spotterSample(tokenTimes, decodes, frames, TRAILING_BLANKS) ?: return null
            return timeline.micPosition(sample)
        }

        fun reset() {
            spotter.reset(stream)
            verifier?.reset()
        }

        fun release() {
            stream.release()
            spotter.release()
            verifier?.release()
        }
    }

    /**
     * A stage-1 proposal waiting for a score, at [position] samples into the verifier's stream; its phrase began at
     * [phraseStart] on the microphone timeline.
     */
    private class Proposal(
        val position: Long,
        val detail: String,
        val generation: Long,
        val peakDb: Float,
        val phraseStart: Long?,
    )

    /** Stage 2: [HeyMentraModel]'s recent scores, by the sample position each was computed at. */
    private class Verifier(val model: HeyMentraModel) {
        var samples = 0L
            private set
        private val ends = LongArray(HISTORY)
        private val scores = FloatArray(HISTORY)
        private var count = 0
        val pending = ArrayDeque<Proposal>()

        /** Settings of the strong path ([STRONG_SCORE]; frames 0 turns it off), and its current run. */
        var strongScore = STRONG_SCORE
        var strongFrames = STRONG_FRAMES
        private var strongRun = 0

        /** Where the last strong run completed (and its lowest score), until [takeStrong] collects it. */
        private var strongAt = -1L
        private var strongMin = 0f
        private var runMin = 1f

        /** Position of the last detection (either path), for [SAME_UTTERANCE_SAMPLES]. */
        var lastDetectedAt = Long.MIN_VALUE / 2

        fun reset() {
            model.reset()
            samples = 0
            count = 0
            pending.clear()
            strongRun = 0
            strongAt = -1
            lastDetectedAt = Long.MIN_VALUE / 2
        }

        /** The position of a completed strong run and its lowest score, once; null when there is none. */
        fun takeStrong(): Pair<Long, Float>? {
            if (strongAt < 0) return null
            return (strongAt to strongMin).also { strongAt = -1 }
        }

        fun release() = model.release()

        fun accept(pcm: FloatArray) {
            val base = samples
            model.accept(pcm) { score, consumed ->
                val slot = count % HISTORY
                ends[slot] = base + consumed
                scores[slot] = score
                count++
                if (strongFrames > 0 && score >= strongScore) {
                    runMin = if (strongRun == 0) score else minOf(runMin, score)
                    if (++strongRun >= strongFrames) {
                        strongAt = base + consumed
                        strongMin = runMin
                        strongRun = 0
                    }
                } else {
                    strongRun = 0
                }
            }
            samples = base + pcm.size
        }

        /** The longest run of consecutive scores at least [threshold] ending within [from, to]. */
        fun longestRun(from: Long, to: Long, threshold: Float): Int {
            val window = (maxOf(0, count - HISTORY) until count).map { it % HISTORY }.filter { ends[it] in from..to }
            return longestRunAtLeast(window.map { scores[it] }, threshold)
        }

        /** The best score ending within [from, to], or null when there is none. */
        fun best(from: Long, to: Long): Float? {
            var best: Float? = null
            for (k in maxOf(0, count - HISTORY) until count) {
                val slot = k % HISTORY
                if (ends[slot] in from..to && (best == null || scores[slot] > best)) best = scores[slot]
            }
            return best
        }

        companion object {
            /** 24 scores: 1.92 s, more than a proposal's window. */
            const val HISTORY = 24
        }
    }

    /**
     * Enable [engine] (null: [ENGINE_VERIFIED]) with the spotter model from [modelDir], or disable (releasing the
     * model). Blocks the calling thread (a background dispatcher) until the worker has done it: enabling returns after
     * the model is loaded and `ready` was emitted, and throws when loading fails (no `wake_word` event; the caller
     * reports the rejection).
     */
    fun configure(enabled: Boolean, modelDir: String?, engine: String? = null) {
        val kind = engine ?: ENGINE_VERIFIED
        if (enabled && kind != ENGINE_VERIFIED && kind != ENGINE_CLASSIC) {
            throw IllegalArgumentException("Unknown wake-word engine $kind")
        }
        if (enabled && modelDir.isNullOrBlank()) {
            throw IllegalArgumentException("modelDir is required to enable wake-word detection")
        }
        active = false
        val token = generation.incrementAndGet()
        val done = CompletableFuture<Unit>()
        submit {
            try {
                if (enabled) enable(kind, modelDir!!, token) else disable()
                done.complete(Unit)
            } catch (error: Throwable) {
                done.completeExceptionally(error)
            }
        }
        try {
            done.get()
        } catch (error: ExecutionException) {
            throw error.cause ?: error
        }
    }

    /** Release the model without waiting (module teardown). */
    fun shutdown() {
        active = false
        generation.incrementAndGet()
        submit { disable() }
    }

    private fun enable(kind: String, modelDir: String, token: Long) {
        lastDetection = 0
        gain.reset()
        tuningCheckedAt = 0
        val loaded = engine
        if (loaded != null && loaded.key == "$kind:$modelDir") {
            loaded.reset()
        } else {
            disable()
            try {
                engine = load(kind, modelDir)
            } catch (error: Throwable) {
                // The caller's promise rejects; the engine reports it as a wake_word error.
                val message =
                    when (error) {
                        is LinkageError -> "On-device wake-word detection is not available in this build"
                        else -> error.message ?: "Could not load the wake-word model"
                    }
                throw IllegalStateException(message, error)
            }
        }
        // A newer configure() call supersedes this one: don't report or listen for it.
        if (token != generation.get()) return
        active = true
        emit("ready", token)
    }

    private fun disable() {
        closeDump()
        val loaded = engine ?: return
        engine = null
        try {
            loaded.release()
        } catch (error: Exception) {
            Bridge.log("WAKE_WORD: release failed: ${error.message}")
        }
        Bridge.log("WAKE_WORD: model released")
    }

    private fun load(kind: String, modelDir: String): Engine {
        val dir = File(modelDir)
        val missing = MODEL_FILES.filter { name -> !File(dir, name).let { it.isFile && it.length() > 0 } }
        if (missing.isNotEmpty()) {
            throw IllegalStateException("Wake-word model is incomplete; missing ${missing.joinToString()}")
        }
        fun path(name: String) = File(dir, name).absolutePath
        // sherpa-onnx exits the process on a bad keyword line; refuse it here instead, where it can be caught.
        KeywordsValidator.problem(File(dir, "keywords.txt").readText(), KeywordsValidator.symbols(File(dir, "tokens.txt").readText()))
            ?.let { throw IllegalArgumentException("Invalid keywords.txt: $it") }
        val keywordsPath = tuning.keywords?.let { overrideKeywords(dir, it) } ?: path("keywords.txt")
        val verifier = if (kind == ENGINE_VERIFIED) Verifier(HeyMentraModel(Bridge.getContext().assets)) else null
        val model =
            OnlineModelConfig(
                transducer =
                    OnlineTransducerModelConfig(
                        encoder = path("encoder.int8.onnx"),
                        decoder = path("decoder.onnx"),
                        joiner = path("joiner.int8.onnx"),
                    ),
                tokens = path("tokens.txt"),
                numThreads = 1,
            )
        val config =
            KeywordSpotterConfig(
                modelConfig = model,
                keywordsFile = keywordsPath,
                numTrailingBlanks = TRAILING_BLANKS,
                maxActivePaths = 8,
            )
        val spotter =
            try {
                // Null AssetManager: load from files.
                KeywordSpotter(null, config)
            } catch (error: Throwable) {
                verifier?.release()
                throw error
            }
        val stream =
            try {
                spotter.createStream("")
            } catch (error: Exception) {
                spotter.release()
                verifier?.release()
                throw error
            }
        Bridge.log(
            "WAKE_WORD: model loaded from $modelDir (keywords $keywordsPath, engine=$kind" +
                (if (verifier != null) ", verify >= ${tuning.verify}, sensitivity=$sensitivity)" else ")"),
        )
        return Engine("$kind:$modelDir", spotter, stream, verifier)
    }

    /**
     * Called on the audio thread with the microphone audio from [position] on the microphone timeline (`mic_pcm`'s).
     * Never loads or runs the model there.
     */
    fun accept(pcm: ByteArray, position: Long? = null) {
        if (!active || pcm.isEmpty() || pcm.size % 2 != 0) return
        queue.offer(Task.Audio(pcm.copyOf(), generation.get(), position))
        ensureWorker()
    }

    private fun process(task: Task.Audio) {
        if (!active || task.generation != generation.get()) return
        refreshTuning()
        val loaded = engine ?: return
        try {
            writeDump(task.pcm)
            val pcm =
                FloatArray(task.pcm.size / 2) { i ->
                    ((task.pcm[i * 2].toInt() and 0xff) or (task.pcm[i * 2 + 1].toInt() shl 8)).toShort().toFloat()
                }
            gain.targetPeak = tuning.agcTarget
            gain.maxGain = tuning.agcMaxGain
            gain.process(pcm, tuning.agc)
            // The verifier takes int16-valued floats, as openWakeWord's feature models were trained on; sherpa [-1, 1).
            loaded.verifier?.let {
                it.strongScore = tuning.strong
                it.strongFrames = tuning.strongFrames
                it.accept(pcm)
            }
            loaded.timeline.add(loaded.samples, task.position, pcm.size)
            loaded.stream.acceptWaveform(FloatArray(pcm.size) { pcm[it] / 32768f }, SAMPLE_RATE)
            loaded.samples += pcm.size
            while (loaded.spotter.isReady(loaded.stream)) {
                loaded.spotter.decode(loaded.stream)
                if (++loaded.decodes == 1L) loaded.samplesAtFirstDecode = loaded.samples
                if (loaded.framesPerDecode == null) {
                    loaded.framesPerDecode =
                        PhraseStart.framesPerDecode(loaded.samplesAtFirstDecode, loaded.samples, loaded.decodes)
                }
                val result = loaded.spotter.getResult(loaded.stream)
                if (result.keyword.isNotEmpty()) {
                    loaded.spotter.reset(loaded.stream)
                    val phraseStart = loaded.phraseStart(result.timestamps)
                    // The newest audio the detector has, and how long before it the phrase began.
                    val heard = task.position?.let { it + pcm.size }
                    val began = if (phraseStart == null || heard == null) "unknown" else "${(heard - phraseStart) / 16}ms"
                    // sherpa-onnx 1.13.2's KeywordSpotterResult has no score: keyword, tokens and token
                    // timestamps only. The tokens tell which keywords.txt pronunciation matched.
                    val peakDb = gain.recentPeakDb()
                    val detail =
                        "keyword=${result.keyword} tokens=${result.tokens.joinToString(" ")} " +
                            "tokenTimes=${result.timestamps.joinToString(",") { String.format("%.2f", it) }} " +
                            "peak=${String.format("%.1f", peakDb)}dBFS gain=${String.format("%.2f", gain.currentGain)} " +
                            "pos=${loaded.verifier?.samples ?: 0} phraseStart=${phraseStart ?: "unknown"} " +
                            "began=$began before mic=${heard ?: "unknown"}"
                    val verifier = loaded.verifier
                    if (verifier == null) {
                        detected(task.generation, "engine=classic $detail", "spotter", "none", null, phraseStart)
                    } else {
                        verifier.pending.addLast(Proposal(verifier.samples, detail, task.generation, peakDb, phraseStart))
                    }
                }
            }
            loaded.verifier?.let {
                resolve(it)
                resolveStrong(it, task.generation)
            }
        } catch (error: Exception) {
            if (task.generation == generation.get()) {
                active = false
                emit("error", task.generation, error.message ?: "Wake-word detection failed")
            }
        }
    }

    /**
     * Confirm each pending proposal as soon as a score in its window passes (over the app's own speech, a run of
     * [OWN_SPEECH_RUN]); reject it once the window is over.
     */
    private fun resolve(verifier: Verifier) {
        // Over the app's own speech the wake word hears what of its echo the canceller's linear filter leaves.
        val run = if (PhoneEchoCanceller.removesEcho()) OWN_SPEECH_RUN else 1
        while (verifier.pending.isNotEmpty()) {
            val proposal = verifier.pending.first()
            val windowStart = proposal.position - VERIFY_BEFORE_SAMPLES
            val windowEnd = proposal.position + VERIFY_AFTER_SAMPLES
            val best = verifier.best(windowStart, windowEnd)
            val score = "score=${best?.let { String.format("%.3f", it) } ?: "none"}"
            val threshold = if (proposal.peakDb < tuning.quietDb) tuning.verifyQuiet else tuning.verify
            when {
                best != null && best >= threshold && verifier.longestRun(windowStart, windowEnd, threshold) >= run -> {
                    verifier.pending.removeFirst()
                    if (proposal.position - verifier.lastDetectedAt < SAME_UTTERANCE_SAMPLES) {
                        Bridge.log("WAKE_WORD: same utterance (already detected) $score ${proposal.detail}")
                    } else {
                        verifier.lastDetectedAt = proposal.position
                        detected(
                            proposal.generation,
                            "engine=verified $score ${proposal.detail}",
                            "spotter+verifier",
                            String.format("%.3f", best),
                            best,
                            proposal.phraseStart,
                        )
                    }
                }
                verifier.samples >= windowEnd -> {
                    verifier.pending.removeFirst()
                    Bridge.log("WAKE_WORD: rejected by verifier $score ${proposal.detail} ts=${System.currentTimeMillis()}")
                }
                else -> return
            }
        }
    }

    /**
     * The verifier alone: wake on a completed strong run unless the spotter's path already took this utterance or the
     * input is quiet ([strongRunIsQuiet]).
     */
    private fun resolveStrong(verifier: Verifier, token: Long) {
        val (position, min) = verifier.takeStrong() ?: return
        if (position - verifier.lastDetectedAt < SAME_UTTERANCE_SAMPLES) return
        val peakDb = gain.recentPeakDb()
        if (strongRunIsQuiet(peakDb, tuning.quietDb)) {
            Bridge.log(
                "WAKE_REJECT layer=host path=verifier-alone reason=quiet score>=${String.format("%.3f", min)} " +
                    "x${verifier.strongFrames} peak=${String.format("%.1f", peakDb)}dBFS " +
                    "quietDb=${String.format("%.1f", tuning.quietDb)} pos=$position ts=${System.currentTimeMillis()}",
            )
            return
        }
        verifier.lastDetectedAt = position
        // A proposal still waiting for this utterance would only repeat it.
        verifier.pending.removeAll { position - it.position in -SAME_UTTERANCE_SAMPLES..SAME_UTTERANCE_SAMPLES }
        detected(
            token,
            "engine=strong score>=${String.format("%.3f", min)} x${verifier.strongFrames} " +
                "peak=${String.format("%.1f", peakDb)}dBFS pos=$position",
            "verifier-alone",
            "${String.format("%.3f", min)}x${verifier.strongFrames}",
            min,
            null,
        )
    }

    /**
     * Re-read the sensitivity level and [WakeWordTuning]'s file at most every [WakeWordTuning.CHECK_MS]; reload the
     * spotter for new keywords.
     */
    private fun refreshTuning() {
        val now = System.currentTimeMillis()
        if (now - tuningCheckedAt < WakeWordTuning.CHECK_MS) return
        tuningCheckedAt = now
        try {
            dump?.flush()
        } catch (_: Exception) {
        }
        val text = WakeWordTuning.read()
        val (level, thresholds) = readSensitivity()
        if (text == tuningText && thresholds == sensitivityThresholds && tuningChecked) return
        tuningChecked = true
        tuningText = text
        sensitivity = WakeWordSensitivity.describe(level, thresholds)
        sensitivityThresholds = thresholds
        val previous = tuning
        tuning = WakeWordTuning.parse(text, WakeWordSensitivity.tuning(thresholds))
        Bridge.log(
            "WAKE_WORD: tuning sensitivity=$sensitivity${if (text == null) "" else " + " + WakeWordTuning.FILE}: $tuning",
        )
        if (!tuning.dump) closeDump()
        val loaded = engine ?: return
        if (tuning.keywords != previous.keywords) {
            val kind = loaded.key.substringBefore(':')
            val modelDir = loaded.key.substringAfter(':')
            try {
                val fresh = load(kind, modelDir)
                loaded.release()
                engine = fresh
                // Positions restart with the new engine; so does the dump.
                closeDump()
            } catch (error: Throwable) {
                Bridge.log("WAKE_WORD: tuning keywords rejected: ${error.message}")
                tuning =
                    WakeWordTuning.parse(
                        text?.lines()?.filterNot { it.trim().startsWith("kw ") }?.joinToString("\n"),
                        WakeWordSensitivity.tuning(sensitivityThresholds),
                    )
            }
        }
    }

    private var tuningChecked = false
    private var sensitivityThresholds = WakeWordSensitivity.preset(WakeWordSensitivity.NORMAL)

    /** The preset and its overrides from the store ([WakeWordSensitivity]'s keys). */
    private fun readSensitivity(): Pair<String, WakeWordSensitivity.Thresholds> =
        try {
            fun get(key: String) = DeviceStore.store.get("bluetooth", key)
            val level = WakeWordSensitivity.normalize(get(WakeWordSensitivity.STORE_KEY))
            level to
                WakeWordSensitivity.thresholds(
                    level,
                    get(WakeWordSensitivity.SCORE_KEY),
                    get(WakeWordSensitivity.FRAMES_KEY),
                    get(WakeWordSensitivity.COOLDOWN_KEY),
                )
        } catch (error: Exception) {
            WakeWordSensitivity.NORMAL to WakeWordSensitivity.preset(WakeWordSensitivity.NORMAL)
        }

    /** A keywords.txt with [text], after checking it the way the built-in one is checked. */
    private fun overrideKeywords(modelDir: File, text: String): String {
        KeywordsValidator.problem(text, KeywordsValidator.symbols(File(modelDir, "tokens.txt").readText()))
            ?.let { throw IllegalArgumentException("Invalid tuning keywords: $it") }
        val file = File(Bridge.getContext().cacheDir, "wake_keywords_tuning.txt")
        file.writeText(text + "\n")
        return file.absolutePath
    }

    private fun writeDump(pcm: ByteArray) {
        if (!tuning.dump) return
        try {
            val out =
                dump ?: run {
                    val dir = File(WakeWordTuning.dir() ?: return, "wake_dump").apply { mkdirs() }
                    val file = File(dir, "${System.currentTimeMillis()}.pcm")
                    // Positions in WAKE_WORD lines count samples from enable; the dump starts here.
                    Bridge.log("WAKE_WORD: dump ${file.absolutePath} starts at pos=${engine?.verifier?.samples ?: 0}")
                    dumpBytes = 0
                    java.io.BufferedOutputStream(java.io.FileOutputStream(file), 64 * 1024).also { dump = it }
                }
            if (dumpBytes > MAX_DUMP_BYTES) return
            out.write(pcm)
            dumpBytes += pcm.size
        } catch (error: Exception) {
            Bridge.log("WAKE_WORD: dump failed: ${error.message}")
            closeDump()
        }
    }

    private fun closeDump() {
        val out = dump ?: return
        dump = null
        try {
            out.close()
        } catch (_: Exception) {
        }
    }

    /**
     * [path]: which stage accepted it (spotter+verifier, verifier-alone, spotter); [score]: the verifier's, as shown
     * and as a number ([value], null when the verifier didn't score it); [phraseStart]: where the phrase began on the
     * microphone timeline, when the spotter timed it ([PhraseStart]; not on the verifier-alone path).
     */
    private fun detected(token: Long, detail: String, path: String, score: String, value: Float?, phraseStart: Long?) {
        val now = System.currentTimeMillis()
        when {
            !active || token != generation.get() -> return
            OwnSpeechPlayback.audible(OWN_SPEECH_TAIL_MS, now) ->
                Bridge.log("WAKE_WORD: suppressed (own speech playing) $detail ts=$now")
            now - lastDetection < tuning.cooldownMs -> Bridge.log("WAKE_WORD: suppressed (cooldown) $detail ts=$now")
            else -> {
                lastDetection = now
                // Heard over the app's own speech, whose echo the canceller removes (otherwise it'd be suppressed above).
                val duringOwnSpeech = PhoneEchoCanceller.removesEcho()
                Bridge.log("WAKE_WORD: detected $detail ts=$now")
                Bridge.log(
                    "WAKE_ACCEPT layer=host path=$path score=$score sensitivity=$sensitivity " +
                        "ownSpeech=${if (duringOwnSpeech) "removed" else "none"} ts=$now",
                )
                Bridge.sendWakeWord(
                    "detected",
                    PHRASE,
                    "path=$path score=$score sensitivity=${sensitivity.replace(' ', ',')}",
                    path = path,
                    score = value,
                    duringOwnSpeech = duringOwnSpeech,
                    phraseStartPosition = phraseStart,
                )
            }
        }
    }

    private fun emit(kind: String, token: Long, message: String? = null) {
        if (token != generation.get()) return
        Bridge.sendWakeWord(kind, PHRASE, message)
    }

    private fun submit(action: () -> Unit) {
        queue.offer(Task.Control(action))
        ensureWorker()
    }

    private fun ensureWorker() {
        if (workerThread != null) return
        synchronized(this) {
            if (workerThread != null) return
            workerThread =
                Thread({ runLoop() }, "WakeWordDetector").apply {
                    isDaemon = true
                    start()
                }
        }
    }

    private fun runLoop() {
        while (true) {
            when (val task = queue.poll(60_000) ?: continue) {
                is Task.Audio -> process(task)
                is Task.Control ->
                    try {
                        task.action()
                    } catch (error: Throwable) {
                        Bridge.log("WAKE_WORD: control task failed: ${error.message}")
                    }
            }
        }
    }
}
