# Mentra QC

Factory quality check for Mentra Live 2 glasses, built on Mentra Engine the same way as the
[Bluetooth example](../bluetooth/react-native/README.md). The Start page lists the Mentra Live 2 glasses in pairing
mode around, live, from Engine's Mentra Live pairing scan (`src/qc/glassesSelection.ts`): new units, with no owner, open
pairing by themselves once they have started. One unit is selected by itself; with several, the worker taps theirs. Each
shows its last status on this phone as the checklist's mark (green check PASS, red cross FAIL,
grey dash Aborted, kept with QC's settings by the unit's Bluetooth address, which QC's BES update doesn't change as it does
the unit's name, `src/qc/lastVerdict.ts`), so units not yet QC'd have no mark; units QC'd on
another phone have none either. With none listed, Start is disabled and
the page says to turn the glasses on and, if they don't appear, to put them in pairing mode: a 5 s hold of the
button on a Mentra Live 2, three presses of the power button on a Mentra Live 1. Start also waits for the phone to be ready for
the Wi-Fi link, Gallery sync and the system update, as Engine's sync checks it (`engine.gallery.phoneReadiness()`): Location on, Wi-Fi
on (no internet is needed) and 500 MB free. The page says which to fix, and reads them again every 3 s and when QC comes
back from the phone's settings. With automatic checks, operator actions and the system update switched off, the phone isn't
checked. The worker presses Start; the automatic checks
run by themselves, independent ones in parallel:

- **Pairing:** pairs the selected unit at once, through the same pairing flow that scanned for it, with no button press,
  and shows it verified. The phone unpaired the last unit before the Start page's scan.
- **BES update** and **System update**, side by side, through Engine's Mentra Live update flow, as the Mentra App installs them, from the images packaged in QC (`src/qc/QcUpdate.tsx`): the BES `qc-update.json` pins, over Bluetooth, and the system it pins, over the glasses' hotspot, which brings the glasses app that system carries. Engine picks the image as it does for the Mentra App: the patch from the factory system (`mentra_live_2/sw5100/factory-systems.json`) on a unit flashed with it, and the full system image on a unit on any other system. No internet is needed, on the phone or the glasses. Each line passes once its part is installed. A unit already on the pinned system passes System update at once.
- **Gallery before QC** asks the glasses for a fresh count before taking any photos or videos. Back up and remove existing files first. After an interrupted run on the same phone, QC asks to confirm recovery if all files fit the earlier run; if the unit was interrupted on another phone or has extra QC files, the failed row offers **Clear gallery**, which asks the same confirmation, syncs and clears the active gallery, and resumes QC on the already-paired unit. Starting another run clears the previous PASS.
- **Versions:** the unit reports its system and BES (`src/qc/checks.ts`).
- **Board:** no board fault from the BES at the unit's last link-up, other than the amplifiers, which Speakers reports (`src/qc/checks.ts`).
- **Serial and MACs:** the unit reports its serial and its Bluetooth and Wi-Fi addresses (`src/qc/hardwareChecks.ts`).
- Glasses software from before these answers can't give them, so on Mentra Live 2 the two rows are skipped, grey with the versions that say so, as the unit reports them (`notSentBy` in `src/qc/checks.ts`): Board before glasses app and BES 306000515 / 3.6.0.515, Serial and MACs before glasses app and system 306000519, such as the PVT factory software (306000439, BES 3.6.0.437). Release numbers grow with the code; pull-request builds (sequence 3000 and up) are always checked. Software that sends them and doesn't answer fails.
- **Battery, LED, Wi-Fi scan:** `src/qc/hardwareChecks.ts`.
- **Wi-Fi link:** after the scan, QC holds the glasses' Wi-Fi link through the glasses Wi-Fi service (`holdGlassesWifi`, which gallery sync holds it through too) until the run ends (`src/qc/wifiLink.ts`). It passes once the link is up, with how long it took, and fails with the service's reason otherwise. Photo and Gallery sync run either way: a full photo comes over Bluetooth while the link is down.
- **Photo:** a full-size photo, over the Wi-Fi link, judged on brightness and contrast (`src/qc/camera.ts`). QC retries the camera’s auto-exposure sequence failure code 0 once and shows the reason.
- **Video, microphone:** a 5 s video, then 3 s of the glasses' microphone.
- **Speakers:** at full media volume the glasses’ microphone listens for a four-note pattern and retries a missed pattern once. The pattern plays in mono on Live 2 systems 306000765 and 306000767, or once per side on other Live 2 systems. A missing left or right amplifier always fails this check.

Then **Your turn** fills the screen, one check at a time (`src/qc/QcOperator.tsx`, list in `src/qc/operatorChecks.ts`): first with the glasses in hand, then worn, as the touch pad and speakers are used, then set down:

- **Charger:** the worker plugs in the charger, then unplugs it; each turns green when the glasses report the charger's cable connected, then not (Mentra Live 2's BES sends `charger_connected`, the charger's power-good bit, so a full battery on its cable passes too; Mentra Live 1 doesn't report its cable, so there it's charging, then not: `chargerState` in `src/qc/operatorChecks.ts`).
- **Button hold:** it starts a video on the glasses. Each button check is seen in the glasses' own button events.
- **Privacy light:** QC holds the white camera light on, as the video does; Pass or Fail.
- **Button press:** it stops the video.
- **RGB light:** it cycles red, green and blue; the worker taps Pass or Fail.
- **Glasses on:** the worker puts the glasses on; it turns green when the wear sensor reports worn (QC asks it every second).
- **Touch pad:** single, double and triple tap, touch and hold, and swipe forward and backward, with the glasses on (the pad is one strip along the temple, so there is no up or down). Each turns green when the glasses report it.
- **Speakers by ear:** on systems 306000765 and 306000767 one four-second mono sample plays at 75% of the phone’s media volume steps. Replay repeats it on demand and QC restores the previous volume. Pass only if both speakers sound clear. Other systems ask about each side separately.
- **Set down, last:** the worker takes the glasses off and sets them down untouched, since a hand on the frame reads as worn; it turns green when the sensor reports not worn.

A state, button or touch check not seen within 10 s says Not detected: Retry waits for it again, Continue fails it and goes on.

Last, by themselves:

- **Gallery sync:** the photo and the videos come to the phone over the glasses' Wi-Fi, the button's video included.
- **Video sound:** QC decodes each video's sound track on the phone (`modules/video-sound`) and takes its typical loudness, the median of 20 ms windows, so a click doesn't count. Quieter than about -70 dB is silent and fails, and so does a video more than half clipped. A working microphone in a quiet room records about -62 dB.
- **Media cleanup** checks the active gallery again before unpairing, including on failure and abort. QC still syncs test captures to clear the glasses if Gallery sync scoring is disabled. The phone only scores video from a successful sync in this run. If cleanup cannot be confirmed, set the unit aside and retry on this phone. Stop an active button recording first.
  On systems 765 and 767, acknowledged files leave the visible gallery but remain in recoverable trash for at least seven days. An empty gallery does not certify physical erasure.
- **Unpair:** last, while the unit is still connected, QC unpairs it as Abort and the Mentra App do, so it opens pairing for its customer at its next start; the phone removes its own bond too. QC sends the unpair and doesn't wait for the glasses to confirm it. A Mentra Live 2 keeps this phone's keys as a former owner's until ship mode, which erases every bond: ship mode must be the last factory step, after QC.

QC shows PASS when all required checks pass and FAIL otherwise. The result lists disabled sections and any individual checks skipped, with their reasons.

**Settings**, from the Start page, choose the glasses, Mentra Live 2 (the default) or Mentra Live 1, and switch off
whole sections to go faster (`src/qc/sections.ts`): BES firmware, System firmware, the automatic checks, Gallery sync (with Video sound, which measures the synced videos), the worker's actions (charger, button, touch pad, wear) and the worker's questions (lights, speakers). Only BES and System firmware default to off. The phone keeps the choices (`src/qc/model.ts`). On Mentra Live 1 the updates and the
Speakers loopback don't apply: the updates' switches are greyed out, their rows say so, and they are omitted from the skipped list.
Changing the model scans for it again. A section switched off shows its rows as Skipped in Settings, which never fails the unit. Start and the result list what was skipped. It opens in Chinese; the EN button at the top right switches to English, and QC remembers the choice. The plan for the offline factory
app is in the Mentra monorepo's `design_docs/hardware/live-2/factory-qc-offline/plan.md`.

App id: `com.mentra.qc`.

## Factory firmware compatibility

QC uses the published Engine and Bluetooth SDK from `3.6.0-dev.2254`. They send the Wi-Fi scan and
the updates as the flashing package's glasses app answers them. The glasses app of the packages before it
(306000765, 306000767) doesn't answer them: QC only updates such a unit, and its Wi-Fi checks fail with
the updates off. Keep both dependencies pinned together in `package.json` and the examples lockfile. Before
moving them, run the update-off and recheck routines on the flashing package's software and on the update's.

## Download

Each dev and staging release publishes QC's signed APK, with the Mentra Live 2 BES and system that
`qc-update.json` pins packaged in it (`assets/qc-update/`, added by CI, never in git), in the Mentra Live 2 manifest's
own keys: `bes_firmware`, `sw5100_patches` from the factory system, and the system's full image, `sw5100_full_ota`
(about 400 MB), for a unit on any other system. Pin all three from the same release's Mentra Live 2 manifest, and
change the pin only after checking it against a unit flashed with the current flashing firmware:
`https://artifactscdn.mentraglass.com/Mentra-Community/MentraOS/releases/mentra-builds-v<version>/mentra-qc-<release>.apk`,
for example `mentra-builds-v3.6.0/mentra-qc-3.6.0-dev.2069.apk`. A PR labeled `build-apps` publishes its own build.

## Run on an Android phone

From `examples/`:

```bash
bun install
cd mentra-live-2-qc
ANDROID_SERIAL=<phone serial> bun run android:dev
```

`android:dev` starts Metro, installs the development build on the phone and opens it; every save
reloads the app. A development build has no packaged update, so its update rows fail; use a CI build to update
units.
