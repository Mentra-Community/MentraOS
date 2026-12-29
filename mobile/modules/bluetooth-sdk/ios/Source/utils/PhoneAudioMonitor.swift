//
//  PhoneAudioMonitor.swift
//  AOS
//
//  Tracks whether this app is playing audio, which the mic watchdog reads: glasses audio is not
//  expected while the app plays its own.
//

import Foundation

class PhoneAudioMonitor {
    /// Singleton instance
    private static var instance: PhoneAudioMonitor?

    private var ownAppAudioPlaying = false

    private init() {}

    static func getInstance() -> PhoneAudioMonitor {
        if instance == nil {
            instance = PhoneAudioMonitor()
        }
        return instance!
    }

    func isOwnAppAudioPlaying() -> Bool {
        ownAppAudioPlaying
    }

    /// Notify the monitor that our own app started/stopped playing audio
    /// Called from RN AudioPlaybackService via Bridge
    func setOwnAppAudioPlaying(_ playing: Bool) {
        guard ownAppAudioPlaying != playing else { return }

        ownAppAudioPlaying = playing
        Bridge.log("PhoneAudioMonitor: Own app audio -> \(playing ? "PLAYING" : "STOPPED")")
    }
}
