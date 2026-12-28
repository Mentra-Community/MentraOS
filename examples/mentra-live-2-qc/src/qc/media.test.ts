import {expect, test} from 'bun:test';

import {msg} from './checks';
import {RunMedia, type ConfirmMode} from './media';
import {photoWithRetry} from './photoRetry';

const signal = new AbortController().signal;
const pass = {pass: true, detail: msg('ok')};
function rig() {
  const saved = new Map<string, string>();
  const store = {getString: (key: string) => saved.get(key), set: (k: string, v: string) => saved.set(k, v), remove: (k: string) => saved.delete(k)};
  const state = {photos: 0, videos: 0, busy: false, confirm: false, modes: [] as (ConfirmMode | undefined)[], syncs: 0, reads: 0, retain: false, fail: false, syncError: ''};
  const run = (unit = 'AA:BB') => new RunMedia(unit, store, {
    query: async () => {
      state.reads++;
      const {photos, videos, busy} = state;
      return {photos, videos, total: photos + videos, cameraBusy: busy, hasContent: photos + videos > 0};
    },
    sync: async () => {
      state.syncs++;
      if (!state.retain) state.photos = state.videos = 0;
      if (state.syncError) return {pass: false, detail: msg('Sync error: {reason}', {reason: state.syncError})};
      return {...pass, pass: !state.fail, photos: 1, videos: ['this-run.mp4']};
    },
    wait: async () => {},
    confirm: async (_counts, mode) => {
      state.modes.push(mode);
      return state.confirm;
    },
  });
  return {state, saved, run};
}

test('existing and unexpected files are never synced, even after a similar run on another pair', async () => {
  const {state, run} = rig();
  const a = run();
  await a.prepare(signal);
  a.expect('photos');
  state.photos = 1;
  state.confirm = true;
  expect((await run('CC:DD').prepare(signal)).pass).toBe(false);
  state.videos = 1;
  expect((await a.cleanup(signal)).pass).toBe(false);
  expect((await run().prepare(signal)).pass).toBe(false);
  expect(state.syncs).toBe(0);
});

test('an interruption needs confirmation on this phone and fresh empty inventory', async () => {
  const {state, run, saved} = rig();
  const a = run();
  await a.prepare(signal);
  a.expect('videos');
  state.videos++;
  expect((await run().prepare(signal)).pass).toBe(false);
  expect(state.syncs).toBe(0);
  state.confirm = true;
  const next = run();
  expect((await next.prepare(signal)).pass).toBe(true);
  expect(saved.size).toBe(0);
  expect(state.syncs).toBe(1);
  expect(next.videos).toEqual([]);
});

test('only a successful sync following both captures supplies video sound, cleanup verifies fresh empty status independently', async () => {
  for (const fail of [true, false]) {
    const {state, run, saved} = rig();
    const a = run();
    await a.prepare(signal);
    a.expect('photos');
    a.expect('videos');
    state.photos = state.videos = 1;
    state.fail = fail;
    state.retain = true;
    expect((await a.gallery(signal, true)).pass).toBe(!fail);
    expect(a.videos).toEqual(fail ? [] : ['this-run.mp4']);
    expect((await a.cleanup(signal)).pass).toBe(false);
    expect(saved.size).toBe(1);
    state.retain = false;
    expect((await a.cleanup(signal)).pass).toBe(fail);
    expect(saved.size).toBe(0);
  }
});

test('failed prerequisites block scoring, but cleanup still waits for a late capture and removes it', async () => {
  const {state, run} = rig();
  const a = run();
  await a.prepare(signal);
  a.expect('videos');
  expect((await a.gallery(signal, false)).pass).toBe(false);
  expect(a.videos).toEqual([]);
  expect(state.syncs).toBe(0);
  let finish!: () => void;
  const capture = a.track(new Promise<void>(resolve => {finish = resolve;}).then(() => {state.videos++;}));
  const cleanup = a.cleanup(signal);
  finish();
  await capture;
  expect((await cleanup).pass).toBe(true);
  expect(state.syncs).toBe(1);
  expect(state.videos).toBe(0);
});

test('an active recording cannot be mistaken for an empty unit', async () => {
  const {state, run} = rig();
  const a = run();
  await a.prepare(signal);
  a.expect('videos');
  state.busy = true;
  expect((await a.cleanup(signal)).pass).toBe(false);
  expect(state.syncs).toBe(0);
});

test('only AE failure 0 gets a single retry, and never after a timeout or abort', async () => {
  for (const mode of ['retry', 'abort', 'other', 'twice']) {
    let calls = 0;
    const controller = new AbortController();
    const photo = () => photoWithRetry(async () => {
      calls++;
      if (calls === 1 || mode === 'twice') throw new Error(mode === 'other' ? 'AE sequence failed: 1' : 'AE sequence failed: 0');
      return pass;
    }, controller.signal, async () => {if (mode === 'abort') controller.abort();});
    if (mode === 'retry') expect((await photo()).detail.text).toContain('second try');
    else await expect(photo()).rejects.toThrow();
    expect(calls).toBe(mode === 'retry' || mode === 'twice' ? 2 : 1);
  }
});

test('a missing button video prevents scoring an incomplete sync', async () => {
  const {state, run} = rig();
  const a = run();
  await a.prepare(signal);
  a.expect('photos');
  a.expect('videos');
  a.expect('videos');
  state.photos = 1;
  state.videos = 2;
  expect((await a.gallery(signal, true)).pass).toBe(false);
  expect(a.videos).toEqual([]);
});

test('a clean run reads once at admission, once before the only sync and once to confirm cleanup', async () => {
  const {state, run} = rig();
  const a = run();
  await a.prepare(signal);
  a.expect('photos');
  a.expect('videos');
  state.photos = state.videos = 1;
  expect((await a.gallery(signal, true)).pass).toBe(true);
  expect((await a.cleanup(signal)).pass).toBe(true);
  expect(state.syncs).toBe(1);
  expect(state.reads).toBe(3);
});

test('clearExisting lets an operator clear pre-existing media from another phone after confirmation and admits the unit', async () => {
  const {state, saved, run} = rig();
  state.photos = 2;
  const a = run('CC:DD');
  expect((await a.prepare(signal)).pass).toBe(false);
  expect(a.needsClear).toBe(true);
  expect(state.syncs).toBe(0);

  // Declining keeps files untouched and leaves Clear gallery available.
  state.confirm = false;
  expect((await a.clearExisting(signal)).pass).toBe(false);
  expect(state.modes).toEqual(['existing']);
  expect(state.syncs).toBe(0);
  expect(a.needsClear).toBe(true);

  // Confirming syncs and empties the gallery, then admits the unit for QC.
  state.confirm = true;
  expect((await a.clearExisting(signal)).pass).toBe(true);
  expect(state.modes).toEqual(['existing', 'existing']);
  expect(state.syncs).toBe(1);
  expect(a.needsClear).toBe(false);
  expect(saved.size).toBe(0);
  a.expect('photos');
  expect(saved.get('media.CC:DD')).toBe('{"photos":1,"videos":0}');
});

test('clearExisting surfaces sync errors and stays retryable until the gallery is empty', async () => {
  const {state, run} = rig();
  state.photos = 1;
  const a = run('EE:FF');
  expect((await a.prepare(signal)).pass).toBe(false);

  state.confirm = true;
  state.retain = true;
  state.syncError = 'Wi-Fi disconnected';
  const failed = await a.clearExisting(signal);
  expect(failed.pass).toBe(false);
  expect(failed.detail.text).toBe('Sync error: {reason}');
  expect(a.needsClear).toBe(true);

  state.retain = false;
  state.syncError = '';
  expect((await a.clearExisting(signal)).pass).toBe(true);
  expect(a.needsClear).toBe(false);
});
