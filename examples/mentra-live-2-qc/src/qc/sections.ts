import {rowApplies, type Model} from './model';
import type {OperatorCheck} from './operatorChecks';

/**
 * What the factory can switch off on the Settings page to go faster: the BES update, the system update, the automatic
 * checks, Gallery sync (with Video sound, which measures the synced videos), and the worker's two kinds of steps on
 * Your turn. Only the two updates default to off. The phone keeps each choice. A section switched off shows its
 * rows as skipped, which never fails the unit, and the result names it.
 */
export type Section = 'bes' | 'system' | 'auto' | 'gallery' | 'actions' | 'questions';

export const SECTIONS: {key: Section; label: string}[] = [
  {key: 'bes', label: 'BES firmware'},
  {key: 'system', label: 'System firmware'},
  {key: 'auto', label: 'Automatic checks'},
  {key: 'gallery', label: 'Gallery sync'},
  {key: 'actions', label: 'Operator actions'},
  {key: 'questions', label: 'Operator questions'},
];

export type Sections = Record<Section, boolean>;

export const DEFAULT_SECTIONS: Sections = {bes: false, system: false, auto: true, gallery: true, actions: true, questions: true};

/** The sections a row belongs to: it's skipped when any of them is off. Pairing and unpairing always run; Your turn
 * is skipped when both its sections are. Gallery sync and Video sound are automatic checks with a switch of their own;
 * the Wi-Fi link, which Photo and Gallery sync use, runs with the automatic checks. */
export function rowSections(row: string): Section[] {
  if (row === 'beforeMedia' || row === 'cleanup' || row === 'pair' || row === 'unpair' || row === 'operator') return [];
  if (row === 'bes' || row === 'system') return [row];
  return row === 'gallery' || row === 'videoSound' ? ['auto', 'gallery'] : ['auto'];
}

/** The worker's steps that run: the actions (charger, button, touch pad, wear) and the questions (lights, speakers). */
export function operatorChecksOn(checks: OperatorCheck[], on: Sections): OperatorCheck[] {
  return checks.filter(check => on[check.kind === 'ask' ? 'questions' : 'actions']);
}

/** Whether the section has anything to check on this model: the updates are Mentra Live 2's alone. */
export const sectionApplies = (section: Section, model: Model) => (section !== 'bes' && section !== 'system') || rowApplies(section, model);

/** The sections switched off, in the Settings page's order. One that doesn't apply to the model isn't switched off. */
export const skippedSections = (on: Sections, model: Model) =>
  SECTIONS.filter(section => sectionApplies(section.key, model) && !on[section.key]);
