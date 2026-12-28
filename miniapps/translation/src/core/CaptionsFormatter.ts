/** Transcript history and speaker labels. Text fitting belongs to display.render(). */
export interface TranscriptHistoryEntry {
  text: string
  speakerId?: string
  hadSpeakerChange: boolean
}

export interface FormatResult {
  displayText: string
}

export class CaptionsFormatter {
  private finalTranscriptHistory: TranscriptHistoryEntry[] = []
  private partialSpeakerId: string | undefined
  /** Speaker of the newest final in history; a label is due when the next sentence's speaker differs. */
  private lastFinalSpeakerId: string | undefined
  constructor(private maxFinalTranscripts = 30) {}
  /**
   * Process a transcription and format it for display.
   *
   * @param text - The transcription text
   * @param isFinal - Whether this is a final transcription
   * @param speakerId - Optional speaker ID from diarization
   * @param _speakerChanged - Whether the speaker changed from the previous transcription. Not used for
   *   labelling: an interim can change speaker and change back, so labels compare with the last final.
   * @returns Formatted lines for display
   */
  processTranscription(
    text: string | null,
    isFinal: boolean,
    speakerId?: string,
    _speakerChanged?: boolean,
  ): FormatResult {
    const cleanText = text?.trim() ?? ""

    if (!isFinal) {
      return this.processInterim(cleanText, speakerId)
    } else {
      return this.processFinal(cleanText, speakerId)
    }
  }

  /**
   * Process an interim (non-final) transcription.
   */
  private processInterim(text: string, speakerId?: string): FormatResult {
    // Track speaker info for this partial
    if (speakerId) {
      this.partialSpeakerId = speakerId
    }

    // Build display text from history + partial
    const displayText = this.buildDisplayText(text, this.partialSpeakerId, this.isSpeakerChange(this.partialSpeakerId))

    return {displayText}
  }

  /**
   * Process a final transcription.
   */
  private processFinal(text: string, speakerId?: string): FormatResult {
    // Use tracked partial speaker info if available
    const finalSpeakerId = speakerId || this.partialSpeakerId

    // Clear partial speaker tracking
    this.partialSpeakerId = undefined

    // Add to transcript history. An empty final only redraws it and keeps the last speaker.
    if (text) {
      this.addToHistory(text, finalSpeakerId, this.isSpeakerChange(finalSpeakerId))
      if (finalSpeakerId) {
        this.lastFinalSpeakerId = finalSpeakerId
      }
    }

    // Build display text from history only (no partial)
    const displayText = this.buildDisplayText("", undefined, false)

    return {displayText}
  }

  /**
   * Whether text by this speaker needs a new labelled line after the last final.
   */
  private isSpeakerChange(speakerId?: string): boolean {
    return speakerId !== undefined && speakerId !== this.lastFinalSpeakerId
  }

  /**
   * Build display text from history and optional partial text.
   * Adds speaker labels [N]: when speaker changes, always on a new line.
   */
  private buildDisplayText(partialText: string, partialSpeakerId?: string, partialSpeakerChanged?: boolean): string {
    let result = ""

    // Add history entries with speaker labels
    for (const entry of this.finalTranscriptHistory) {
      if (entry.hadSpeakerChange && entry.speakerId) {
        // Speaker change: add newline before label (if not at start)
        if (result.length > 0) {
          result += "\n"
        }
        result += `[${entry.speakerId}]: ${entry.text}`
      } else {
        // Same speaker: append with space
        if (result.length > 0) {
          result += " "
        }
        result += entry.text
      }
    }

    // Add partial text if present
    if (partialText) {
      if (partialSpeakerChanged && partialSpeakerId) {
        // Speaker change: add newline before label (if not at start)
        if (result.length > 0) {
          result += "\n"
        }
        result += `[${partialSpeakerId}]: ${partialText}`
      } else {
        // Same speaker: append with space
        if (result.length > 0) {
          result += " "
        }
        result += partialText
      }
    }

    return result
  }

  /**
   * Add a transcript to history with speaker information.
   */
  private addToHistory(transcript: string, speakerId?: string, speakerChanged?: boolean): void {
    if (!transcript.trim()) return

    this.finalTranscriptHistory.push({
      text: transcript,
      speakerId,
      hadSpeakerChange: speakerChanged ?? false,
    })

    // Trim history if needed
    while (this.finalTranscriptHistory.length > this.maxFinalTranscripts) {
      this.finalTranscriptHistory.shift()
    }
  }

  /**
   * Get the transcript history with speaker information preserved.
   */
  getFinalTranscriptHistory(): TranscriptHistoryEntry[] {
    return [...this.finalTranscriptHistory]
  }

  /**
   * Get combined transcript history as a single string.
   * Note: This doesn't include speaker labels - use buildDisplayText for that.
   */
  getCombinedTranscriptHistory(): string {
    return this.finalTranscriptHistory.map((entry) => entry.text).join(" ")
  }

  /**
   * Clear all history and reset state.
   */
  clear(): void {
    this.finalTranscriptHistory = []
    this.partialSpeakerId = undefined
    this.lastFinalSpeakerId = undefined
  }

  /**
   * Set the maximum number of final transcripts to keep.
   */
  setMaxFinalTranscripts(max: number): void {
    this.maxFinalTranscripts = max
    while (this.finalTranscriptHistory.length > this.maxFinalTranscripts) {
      this.finalTranscriptHistory.shift()
    }
  }

  /**
   * Get the current maximum final transcripts setting.
   */
  getMaxFinalTranscripts(): number {
    return this.maxFinalTranscripts
  }
}
