import {expect, test} from 'bun:test';

import {packagedOtaPin} from './otaPin';

test("a CI build's packaged OTA index is QC's pin; a local build has none and Engine reads its .env", () => {
  const url = 'https://artifactscdn.mentraglass.com/Mentra-Community/Mentra/releases/pr-builds/ota-pr-1-abc.json';
  expect(packagedOtaPin({mentraBuild: {schemaVersion: 2, otaManifestUrl: url}})).toBe(url);
  expect(packagedOtaPin({})).toBeUndefined();
  expect(packagedOtaPin(undefined)).toBeUndefined();
  // Compiled, not yet packaged: no target.
  expect(packagedOtaPin({mentraBuild: {schemaVersion: 2, otaManifestUrl: ''}})).toBeNull();
  expect(() => packagedOtaPin({mentraBuild: {schemaVersion: 1, otaManifestUrl: url}})).toThrow('Unsupported');
  expect(() => packagedOtaPin({mentraBuild: {schemaVersion: 2, otaManifestUrl: 'file:///x'}})).toThrow('Invalid');
});
