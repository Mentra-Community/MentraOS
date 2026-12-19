import {rowApplies, type Model} from './model';
import type {OperatorCheck} from './operatorChecks';

/**
 * What the factory can switch off on the Settings page to go faster: the BES update, the system update, the automatic
 * checks, and the worker's two kinds of steps on Your turn. All on by default, kept on the phone. A section switched off shows its
 * rows as skipped, which never fails the unit, and the result names it, so such a pass is never taken for a full one.
 */
export type Section = 'bes' | 'system' | 'auto' | 'actions' | 'questions';

export const SECTIONS: {key: Section; label: string}[] = [
  {key: 'bes', label: 'BES firmware'},
  {key: 'system', label: 'System firmware'},
  {key: 'auto', label: 'Automatic checks'},
  {key: 'actions', label: 'Operator actions'},
  {key: 'questions', label: 'Operator questions'},
];

export type Sections = Record<Section, boolean>;

export const ALL_ON: Sections = {bes: true, system: true, auto: true, actions: true, questions: true};

/** The section a row belongs to. Pairing and unpairing always run; Your turn is skipped when both its sections are. */
export function rowSection(row: string): Section | undefined {
  if (row === 'pair' || row === 'unpair' || row === 'operator') return undefined;
  return row === 'bes' || row === 'system' ? row : 'auto';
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
