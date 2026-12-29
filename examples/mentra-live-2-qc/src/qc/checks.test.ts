import {expect, test} from 'bun:test';

import {checkBoard, errorDetail, msg, notSent, notSentBy, withInterruptions} from './checks';

test('the Board row fails on any board fault but the amplifiers, and when none are reported', () => {
  expect(checkBoard({boardFaults: []}).pass).toBe(true);
  expect(checkBoard({boardFaults: ['amplifier_right', 'amplifiers_unchecked']}).pass).toBe(true);
  expect(checkBoard({boardFaults: ['charger', 'amplifier_left', 'fuel_gauge']})).toEqual({
    pass: false,
    detail: {text: 'Faults: {faults}', params: {faults: 'charger, fuel_gauge'}},
  });
  expect(checkBoard({})).toEqual({pass: false, detail: {text: 'Faults not reported', params: undefined}});
});

const PVT = {buildNumber: '306000439', mtkFirmwareVersion: '306000439', besFirmwareVersion: '3.6.0.437'};
const TARGET = {buildNumber: '306000669', mtkFirmwareVersion: '306000669', besFirmwareVersion: '3.6.0.667'};

test('software from before the answer skips Board and Serial and MACs, naming the versions', () => {
  expect(notSentBy('board', PVT)).toEqual(
    msg('Software too old to send it: {versions}', {versions: msg('{v0}, {v1}', {v0: msg('glasses app {version}', {version: '306000439'}), v1: msg('BES {version}', {version: '3.6.0.437'})})}),
  );
  expect(notSentBy('identity', PVT)).toBeDefined();
  // A BES that sends faults under a glasses app that doesn't pass them on: still not sent.
  expect(notSentBy('board', {...TARGET, buildNumber: '306000513'})).toBeDefined();
  expect(notSent('Board', msg('x')).skipped).toEqual([{label: 'Board', reason: msg('x')}]);
});

test('software that sends the answer runs the row, and a missing answer then fails it', () => {
  expect(notSentBy('board', TARGET)).toBeUndefined();
  expect(notSentBy('identity', TARGET)).toBeUndefined();
  expect(notSentBy('board', {buildNumber: '306000661', mtkFirmwareVersion: '306000661', besFirmwareVersion: '3.6.0.661'})).toBeUndefined();
  // Pull-request builds number from 3000 up: always checked.
  expect(notSentBy('board', {...TARGET, besFirmwareVersion: '3.6.0.6362'})).toBeUndefined();
  // Versions the unit didn't report never skip: the row runs, and fails on what's missing.
  expect(notSentBy('board', {buildNumber: '', mtkFirmwareVersion: '', besFirmwareVersion: ''})).toBeUndefined();
  expect(checkBoard({}).pass).toBe(false);
});

test('a gallery sync that completed after interruptions says how many and the last reason', () => {
  const detail = msg('5 s');
  expect(withInterruptions(detail, [])).toBe(detail);
  expect(withInterruptions(detail, ['no progress for 180s', 'the glasses Wi-Fi link went down: lost'])).toEqual({
    text: '{detail} · after {count} interruption(s): {reason}',
    params: {detail, count: 2, reason: 'the glasses Wi-Fi link went down: lost'},
  });
});

test("a check that threw shows the SDK's reason and code, not Expo's rejection line", () => {
  const rejected = Object.assign(
    new Error("Call to function 'BluetoothSdk.startVideoRecording' has been rejected.\n→ Caused by: start video recording timed out waiting for glasses response."),
    {code: 'request_timeout'},
  );
  expect(errorDetail(rejected)).toEqual({
    text: '{reason} ({code})',
    params: {reason: 'start video recording timed out waiting for glasses response.', code: 'request_timeout'},
  });
  expect(errorDetail(new Error('No video on the phone'))).toEqual({text: 'No video on the phone', params: undefined});
});
