import {expect, test} from 'bun:test';

import {chooseGlasses} from './glassesSelection';

const unit = (id: string, speaksCode = true) => ({id, speaksCode});

test('one unit in pairing mode is selected by itself, and Start can go', () => {
  const choice = chooseGlasses([unit('A3AC')], undefined);
  expect(choice.selected?.id).toBe('A3AC');
  expect(choice.canStart).toBe(true);
  expect(choice.hint).toBe(false);
});

test('several units: the first listed is selected, the worker can change it, and the choice stays while its unit is listed', () => {
  const units = [unit('A3AC'), unit('K7Q2')];
  expect(chooseGlasses(units, undefined)).toMatchObject({selected: {id: 'A3AC'}, canStart: true, hint: false});
  expect(chooseGlasses(units, undefined).listed.map(g => g.id)).toEqual(['A3AC', 'K7Q2']);
  expect(chooseGlasses(units, 'K7Q2').selected?.id).toBe('K7Q2');
  // The chosen unit left: the one still listed is selected by itself.
  expect(chooseGlasses([unit('A3AC')], 'K7Q2').selected?.id).toBe('A3AC');
});

test('no unit in pairing mode: Start is disabled and the page tells the worker how to put one in it', () => {
  expect(chooseGlasses([], undefined)).toMatchObject({selected: undefined, canStart: false, hint: true});
  // Older firmware lists without pairing mode: never offered.
  expect(chooseGlasses([unit('OLD1', false), {id: 'NEXT', speaksCode: true, updateRequired: true}], undefined)).toMatchObject({canStart: false, hint: true});
});
