import {msg, type CheckResult, type Message, type Skip} from './checks';

/**
 * What the worker checks once the automatic checks are done, one at a time on the "Your turn" screen (QcOperator.tsx):
 * first with the glasses in hand, then worn, then set down.
 * - `touch` and `button`: QC asks for the gesture and sees it in the glasses' own events (`touch_event`'s
 *   gestureName, `button_press`'s pressType); one not seen in time fails.
 * - `state`: QC waits for the glasses to report it: charging or not, or the wear sensor's worn or not.
 * - `ask`: the worker looks or listens and taps Pass or Fail.
 */
export type OperatorCheck =
  | {key: string; label: string; kind: 'touch' | 'button'; expect: string; instruction: string}
  | {
      key: string;
      label: string;
      kind: 'state';
      expect: 'charging' | 'unplugged' | 'worn' | 'unworn';
      instruction: string;
    }
  | {key: string; label: string; kind: 'ask'; show: 'rgb' | 'privacy' | 'left' | 'right'; instruction: string};

export const OPERATOR_CHECKS: OperatorCheck[] = [
  // In hand.
  {key: 'charging', label: 'Charging', kind: 'state', expect: 'charging', instruction: 'Plug in the charger'},
  {key: 'unplugged', label: 'Charger unplugged', kind: 'state', expect: 'unplugged', instruction: 'Unplug the charger'},
  // The hold starts a video on the glasses, which the press then stops, so no recording keeps running.
  {key: 'hold', label: 'Button hold', kind: 'button', expect: 'long', instruction: 'Hold the button for 2 seconds'},
  {key: 'privacy', label: 'Privacy light', kind: 'ask', show: 'privacy', instruction: 'Is the white privacy light on?'},
  {key: 'press', label: 'Button press', kind: 'button', expect: 'short', instruction: 'Press the button once'},
  {key: 'rgb', label: 'RGB light', kind: 'ask', show: 'rgb', instruction: 'Did you see red, green and blue?'},
  // Worn, as the touch pad and speakers are used.
  {key: 'worn', label: 'Wear sensor on', kind: 'state', expect: 'worn', instruction: 'Put the glasses on'},
  // Every gesture Mentra Live 2's touch pad makes, by the SDK's names. The pad is one strip along the temple: its
  // touch chip reports slides along it (forward and backward) and never up or down, which the BES would also forward.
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
  // Last, set down: a hand on the frame reads as worn, so the sensor reads off only once nobody touches them.
  {
    key: 'unworn',
    label: 'Wear sensor off',
    kind: 'state',
    expect: 'unworn',
    instruction: 'Take the glasses off and set them down without touching them',
  },
];

/** How long QC waits for a gesture or state before it says Not detected. */
export const GESTURE_TIMEOUT_MS = 10_000;

/**
 * Whether a Charging check skipped for a full battery makes the unit's pass partial (PARTIAL PASS, named in its Not a
 * full QC line). True: a full battery doesn't show the charger charges it. Set it to false to count the skip as a pass.
 */
export const FULL_BATTERY_SKIP_IS_PARTIAL = true;

/**
 * Why QC can't do the check now, or undefined: a full battery that isn't charging can't show the charger charges it, so
 * Charging is skipped. Only Charging: Charger unplugged still waits for the glasses to report not charging.
 */
export function operatorSkip(check: OperatorCheck, glasses: {battery: number; charging: boolean}): Message | undefined {
  if (check.key === 'charging' && glasses.battery >= 100 && !glasses.charging) return msg('Battery full');
  return undefined;
}

/** The "Your turn" result: it passes when every check it ran passed or was skipped, and names the ones that failed. */
export function operatorVerdict(
  checks: OperatorCheck[],
  passed: Record<string, boolean>,
  skippedReasons: Record<string, Message> = {},
): CheckResult {
  const skips: Skip[] = checks.filter(check => skippedReasons[check.key]).map(check => ({label: check.label, reason: skippedReasons[check.key]}));
  // Charging, on a full battery, is the only check skipped.
  const skipped = FULL_BATTERY_SKIP_IS_PARTIAL ? skips : [];
  const failed = checks.filter(check => !passed[check.key] && !skippedReasons[check.key]);
  if (!failed.length) {
    const count = checks.length - skips.length;
    return {pass: true, skipped, detail: skips.length ? msg('{count} checks · {skipped} skipped', {count, skipped: skips.length}) : msg('{count} checks', {count})};
  }
  // Each name translated where it's shown: '{c0}, {c1}' with a message per name.
  const names = msg(
    failed.map((_, i) => `{c${i}}`).join(', '),
    Object.fromEntries(failed.map((check, i) => [`c${i}`, msg(check.label)])),
  );
  return {pass: false, skipped, detail: msg('Failed: {checks}', {checks: names})};
}
