import {expect, test} from 'bun:test';

import {checkBoard, errorDetail, msg, withInterruptions} from './checks';

test('the Board row fails on any board fault but the amplifiers, and when none are reported', () => {
  expect(checkBoard({boardFaults: []}).pass).toBe(true);
  expect(checkBoard({boardFaults: ['amplifier_right', 'amplifiers_unchecked']}).pass).toBe(true);
  expect(checkBoard({boardFaults: ['charger', 'amplifier_left', 'fuel_gauge']})).toEqual({
    pass: false,
    detail: {text: 'Faults: {faults}', params: {faults: 'charger, fuel_gauge'}},
  });
  expect(checkBoard({})).toEqual({pass: false, detail: {text: 'Faults not reported', params: undefined}});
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
