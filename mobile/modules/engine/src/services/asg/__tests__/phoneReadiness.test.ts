/// <reference types="bun-types" />

import {beforeEach, expect, mock, test} from "bun:test"

import {reactNative} from "../../__tests__/reactNativeTestMock"

const phone = {locationServices: true as boolean | Error, wifi: true as boolean | Error, freeBytes: 0 as number | Error}
const answer = async <T>(value: T | Error): Promise<T> => {
  if (value instanceof Error) throw value
  return value
}
mock.module("@mentra/crust", () => ({default: {isLocationServicesEnabled: () => answer(phone.locationServices)}}))
mock.module("react-native-wifi-reborn", () => ({default: {isEnabled: () => answer(phone.wifi)}}))
mock.module("@dr.pogodin/react-native-fs", () => ({
  getFSInfo: async () => ({freeSpace: await answer(phone.freeBytes)}),
}))

const {phoneReadiness} = await import("../phoneReadiness")

const MB = 1024 * 1024

beforeEach(() => {
  Object.assign(reactNative.Platform as object, {OS: "android"})
  Object.assign(phone, {locationServices: true, wifi: true, freeBytes: 2000 * MB})
})

test("a ready Android phone meets every condition", async () => {
  expect(await phoneReadiness()).toEqual({locationServices: true, wifi: true, storage: true, freeSpaceMB: 2000})
})

test("each unmet condition reads false on its own", async () => {
  Object.assign(phone, {locationServices: false})
  expect(await phoneReadiness()).toMatchObject({locationServices: false, wifi: true, storage: true})
  Object.assign(phone, {locationServices: true, wifi: false})
  expect(await phoneReadiness()).toMatchObject({locationServices: true, wifi: false, storage: true})
  Object.assign(phone, {wifi: true, freeBytes: 499 * MB})
  expect(await phoneReadiness()).toEqual({locationServices: true, wifi: true, storage: false, freeSpaceMB: 499})
})

test("probes that fail block only where the sync always blocked", async () => {
  // A location error blocks; a Wi-Fi probe or storage read that throws is unknown, not unmet.
  Object.assign(phone, {locationServices: new Error("native"), wifi: new Error("probe"), freeBytes: new Error("fs")})
  expect(await phoneReadiness()).toEqual({locationServices: false, wifi: true, storage: true, freeSpaceMB: null})
})

test("iOS has no Location Services or Wi-Fi switch to read", async () => {
  Object.assign(reactNative.Platform as object, {OS: "ios"})
  Object.assign(phone, {locationServices: false, wifi: false})
  expect(await phoneReadiness()).toMatchObject({locationServices: true, wifi: true})
})
