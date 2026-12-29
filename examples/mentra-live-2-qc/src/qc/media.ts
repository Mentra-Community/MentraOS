import {errorDetail, msg, type CheckResult} from './checks';

type Counts = {photos: number; videos: number};
type Status = Counts & {total: number; cameraBusy: boolean; hasContent: boolean};
type Store = {getString(key: string): string | undefined; set(key: string, value: string): void; remove(key: string): void};
export type ConfirmMode = 'interrupted' | 'existing';
type MediaApi = {
  query(): Promise<Status>;
  confirm(counts: Counts, mode?: ConfirmMode): Promise<boolean>;
  sync(signal: AbortSignal): Promise<CheckResult & {photos?: number; videos?: string[]}>;
  wait(ms: number): Promise<void>;
};

const EMPTY = {photos: 0, videos: 0};
const clean = (): CheckResult => ({pass: true, detail: msg('Active gallery empty')});
const unknown = (): CheckResult => ({pass: false, detail: msg('Existing media. Back it up and clear the gallery before QC.')});
const pending = (): CheckResult => ({pass: false, detail: msg('Cleanup pending. Keep this unit aside and retry QC on this phone.')});

function fits(actual: Counts, expected: Counts) {
  return actual.photos <= expected.photos && actual.videos <= expected.videos;
}

/**
 * The factory SDK syncs the whole gallery and acknowledges each capture into recoverable trash.
 * Admit only an empty unit. Record each possible capture before starting it. After interruption
 * counts alone cannot establish ownership, so the operator must also confirm on the same phone.
 */
export class RunMedia {
  private key: string;
  private expected = {...EMPTY};
  private admitted = false;
  private inFlight = new Set<Promise<unknown>>();
  needsClear = false;
  videos: string[] = [];

  constructor(unit: string, private store: Store, private api: MediaApi) {
    this.key = 'media.' + unit;
  }

  /** Wait for native work even when its row has already timed out or unmounted. */
  track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    return work.finally(() => this.inFlight.delete(work));
  }

  expect(kind: keyof Counts) {
    if (!this.admitted) throw new Error('Gallery not checked');
    this.expected[kind]++;
    this.store.set(this.key, JSON.stringify(this.expected));
  }

  private async inventory(signal: AbortSignal): Promise<Status> {
    signal.throwIfAborted();
    const status = await this.api.query();
    signal.throwIfAborted();
    if (status.cameraBusy || status.total !== status.photos + status.videos || status.hasContent !== (status.total > 0)) {
      throw new Error('Gallery not ready');
    }
    return status;
  }

  async prepare(signal: AbortSignal): Promise<CheckResult> {
    const before = await this.inventory(signal);
    if (before.total) {
      const saved = this.store.getString(this.key);
      if (!saved || !fits(before, JSON.parse(saved)) || !(await this.api.confirm(before, 'interrupted'))) {
        this.needsClear = true;
        return unknown();
      }
      const now = await this.inventory(signal);
      if (now.photos !== before.photos || now.videos !== before.videos) {
        this.needsClear = true;
        return unknown();
      }
      await this.api.sync(signal);
      if ((await this.inventory(signal)).total) {
        this.needsClear = true;
        return pending();
      }
    }
    this.needsClear = false;
    this.store.remove(this.key);
    this.admitted = true;
    return clean();
  }

  /**
   * Clear pre-existing media after prepare() refused it, only on explicit operator confirmation.
   * Syncs the active gallery, confirms it is empty, and admits the unit for QC.
   */
  async clearExisting(signal: AbortSignal): Promise<CheckResult> {
    const before = await this.inventory(signal);
    if (before.total) {
      if (!(await this.api.confirm(before, 'existing'))) return unknown();
      const now = await this.inventory(signal);
      if (now.photos !== before.photos || now.videos !== before.videos) return unknown();
      const synced = await this.api.sync(signal);
      if ((await this.inventory(signal)).total) {
        return !synced.pass && synced.detail.text.startsWith('Sync ') ? synced : pending();
      }
    }
    this.needsClear = false;
    this.store.remove(this.key);
    this.admitted = true;
    return clean();
  }

  async gallery(signal: AbortSignal, capturesPassed: boolean): Promise<CheckResult> {
    if (!capturesPassed) return {pass: false, detail: msg('Test photo or video failed. Check the capture rows.')};
    // A freshly stopped video can still be in the camera's integrity check.
    let actual = await this.inventory(signal);
    for (let i = 0; i < 10 && (!actual.photos || !actual.videos); i++) {
      await this.api.wait(1000);
      actual = await this.inventory(signal);
    }
    if (!actual.photos || !actual.videos) return {pass: false, detail: msg('Sync missed test media. Retry QC.')};
    if (!fits(actual, this.expected)) return unknown();
    const result = await this.api.sync(signal);
    signal.throwIfAborted();
    if (result.pass) {
      if (result.photos !== actual.photos || result.videos?.length !== actual.videos) {
        return {...result, pass: false, detail: msg('Sync missed test media. Retry QC.')};
      }
      this.videos = result.videos;
    }
    return result;
  }

  /** Even with Gallery sync switched off, remove test captures before the unit leaves. */
  async cleanup(signal: AbortSignal): Promise<CheckResult> {
    try {
      await Promise.allSettled([...this.inFlight]);
      if (!this.admitted) return this.store.getString(this.key) ? pending() : {pass: true, notChecked: true, detail: msg('Not run')};
      // A normal sync needs just one live check. On abort, allow the camera to finalize first.
      if (!this.videos.length && this.expected.videos) await this.api.wait(1000);
      const actual = await this.inventory(signal);
      if (!fits(actual, this.expected)) return unknown();
      if (actual.total) {
        await this.api.sync(signal);
        if ((await this.inventory(signal)).total) return pending();
      }
      this.store.remove(this.key);
      if (actual.total && this.videos.length) return {pass: false, detail: msg('Extra media cleared after scoring. Retry QC.')};
      return clean();
    } catch (error) {
      return {pass: false, detail: msg('Cleanup pending. Retry QC on this phone. {reason}', {reason: errorDetail(error)})};
    }
  }
}
