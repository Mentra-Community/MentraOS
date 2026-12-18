import {msg, type CheckResult} from './checks';

/**
 * What the worker checks once the automatic checks are done, one at a time on the "Your turn" screen (QcOperator.tsx).
 * - `touch` and `button`: QC asks for the gesture and sees it in the glasses' own events (`touch_event`'s
 *   gestureName, `button_press`'s pressType); one not seen in time fails.
 * - `state`: QC waits for the glasses to report it: charging, or the wear sensor's worn or not.
 * - `ask`: the worker looks or listens and taps Pass or Fail.
 */
export type OperatorCheck =
  | {key: string; label: string; kind: 'touch' | 'button'; expect: string; instruction: string}
  | {key: string; label: string; kind: 'state'; expect: 'charging' | 'worn' | 'unworn'; instruction: string}
  | {key: string; label: string; kind: 'ask'; show: 'rgb' | 'privacy' | 'left' | 'right'; instruction: string};

export const OPERATOR_CHECKS: OperatorCheck[] = [
  {key: 'charging', label: 'Charging', kind: 'state', expect: 'charging', instruction: 'Plug in the charger'},
  // Every gesture the touch surface reports (mentra_touch_api.h), by the SDK's names.
  {key: 'single_tap', label: 'Single tap', kind: 'touch', expect: 'single_tap', instruction: 'Tap the touch pad once'},
  {key: 'double_tap', label: 'Double tap', kind: 'touch', expect: 'double_tap', instruction: 'Tap the touch pad twice'},
  {
    key: 'triple_tap',
    label: 'Triple tap',
    kind: 'touch',
    expect: 'triple_tap',
    instruction: 'Tap the touch pad three times',
  },
  {
    key: 'long_press',
    label: 'Long touch',
    kind: 'touch',
    expect: 'long_press',
    instruction: 'Touch and hold the touch pad',
  },
  {
    key: 'forward_swipe',
    label: 'Swipe forward',
    kind: 'touch',
    expect: 'forward_swipe',
    instruction: 'Swipe forward on the touch pad',
  },
  {
    key: 'backward_swipe',
    label: 'Swipe backward',
    kind: 'touch',
    expect: 'backward_swipe',
    instruction: 'Swipe backward on the touch pad',
  },
  {key: 'up_swipe', label: 'Swipe up', kind: 'touch', expect: 'up_swipe', instruction: 'Swipe up on the touch pad'},
  {
    key: 'down_swipe',
    label: 'Swipe down',
    kind: 'touch',
    expect: 'down_swipe',
    instruction: 'Swipe down on the touch pad',
  },
  {key: 'worn', label: 'Wear sensor on', kind: 'state', expect: 'worn', instruction: 'Put the glasses on'},
  {key: 'unworn', label: 'Wear sensor off', kind: 'state', expect: 'unworn', instruction: 'Take the glasses off'},
  // The hold first: it starts a video on the glasses, which the press then stops, so no recording keeps running.
  {key: 'hold', label: 'Button hold', kind: 'button', expect: 'long', instruction: 'Hold the button for 2 seconds'},
  {key: 'press', label: 'Button press', kind: 'button', expect: 'short', instruction: 'Press the button once'},
  {key: 'rgb', label: 'RGB light', kind: 'ask', show: 'rgb', instruction: 'Did you see red, green and blue?'},
  {key: 'privacy', label: 'Privacy light', kind: 'ask', show: 'privacy', instruction: 'Is the white privacy light on?'},
  {
    key: 'left',
    label: 'Left speaker',
    kind: 'ask',
    show: 'left',
    instruction: 'Did you hear the left speaker clearly, without buzzing or crackling?',
  },
  {
    key: 'right',
    label: 'Right speaker',
    kind: 'ask',
    show: 'right',
    instruction: 'Did you hear the right speaker clearly, without buzzing or crackling?',
  },
];

/** How long QC waits for a gesture or state before it says Not detected. */
export const GESTURE_TIMEOUT_MS = 30_000;

/** The "Your turn" result: it passes when every check passed, and names the ones that didn't. */
export function operatorVerdict(passed: Record<string, boolean>): CheckResult {
  const failed = OPERATOR_CHECKS.filter(check => !passed[check.key]);
  if (!failed.length) return {pass: true, detail: msg('{count} checks', {count: OPERATOR_CHECKS.length})};
  // Each name translated where it's shown: '{c0}, {c1}' with a message per name.
  const names = msg(
    failed.map((_, i) => `{c${i}}`).join(', '),
    Object.fromEntries(failed.map((check, i) => [`c${i}`, msg(check.label)])),
  );
  return {pass: false, detail: msg('Failed: {checks}', {checks: names})};
}
