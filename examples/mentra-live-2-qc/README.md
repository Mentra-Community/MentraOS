# Mentra QC

Factory quality check for Mentra Live 2 glasses, built on Mentra Engine the same way as the
[Bluetooth example](../bluetooth/react-native/README.md). The worker presses Start and puts the
unit in pairing mode; the rest runs by itself, independent checks in parallel:

- **Pairing:** Engine's Mentra Live pairing flow, after unpairing the last unit.
- **Update:** Engine's Mentra Live update flow, to the QC target.
- **Versions:** the unit runs the QC target's system and BES (`src/qc/checks.ts`).
- **Board:** no board fault from the BES at the unit's last link-up, other than the amplifiers, which Speakers reports (`src/qc/checks.ts`).
- **Serial, battery, LED, Wi-Fi scan:** `src/qc/hardwareChecks.ts`.
- **Photo:** a full-size photo, judged on brightness and contrast (`src/qc/camera.ts`).
- **Video, microphone:** a 5 s video, then 3 s of the glasses' microphone.
- **Speakers:** a tone on each side, heard back by the microphone; a side whose amplifier the BES didn't detect fails as such (Mentra Live 2 only).
- **Gallery sync:** the photo and video come to the phone over the glasses' Wi-Fi.
- **Unpair:** last, the phone unpairs the unit while it's still connected, so it ships with no owner and opens pairing for its customer at its next start. The phone removes its own bond too.

It ends with PASS or FAIL for the unit, in English or Chinese. The plan for the offline factory
app is in the Mentra monorepo's `design_docs/hardware/live-2/factory-qc-offline/plan.md`.

App id: `com.mentra.qc`.

## Run on an Android phone

From `examples/`:

```bash
bun install
cd mentra-live-2-qc
ANDROID_SERIAL=<phone serial> bun run android:dev
```

`android:dev` starts Metro, installs the development build on the phone and opens it; every save
reloads the app.

To develop against a Mentra Live 1, which skips the update and the speaker check, set
`EXPO_PUBLIC_QC_MODEL=live`.
