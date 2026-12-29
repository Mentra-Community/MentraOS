/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"

import {fakeSession} from "@mentra/miniapp/testing"

import {AudioGuidanceManager, type AudioGuidanceInput} from "../background/managers/AudioGuidanceManager"

function input(partial: Partial<AudioGuidanceInput> = {}): AudioGuidanceInput {
  return {
    status: "navigating",
    running: true,
    routeRevision: 1,
    pivotIndex: 0,
    maneuverType: "TURN_LEFT",
    instruction: "gira a la izquierda hacia la calle Mayor",
    distanceMeters: 100,
    offRoute: false,
    destinationName: "Café Central",
    arrivalSide: null,
    travelMode: "walking",
    unitSystem: "metric",
    ...partial,
  }
}

async function settleSpeech(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

describe("spoken guidance in the person's language", () => {
  function spanishGuidance() {
    const fake = fakeSession({language: "es-ES"})
    const manager = new AudioGuidanceManager(fake.session.speaker, () => {}, () => fake.session.language)
    manager.setAvailable(true)
    manager.setMode("full")
    return {fake, manager}
  }

  test("in Spanish, a turn and the arrival are spoken in Spanish", async () => {
    const {fake, manager} = spanishGuidance()
    manager.observe(input({distanceMeters: 50}))
    await settleSpeech()
    manager.observe(input({distanceMeters: 8}))
    await settleSpeech()
    manager.observe(input({status: "arrived", running: false, arrivalSide: "right"}))
    await settleSpeech()

    expect(fake.spoken).toEqual([
      "En 50 metros, gira a la izquierda hacia la calle Mayor.",
      "Gira a la izquierda hacia la calle Mayor ahora.",
      "Has llegado a Café Central, a tu derecha.",
    ])
  })

  test("in Spanish, the start of a trip is spoken in Spanish", async () => {
    const {fake, manager} = spanishGuidance()
    manager.beginTrip()
    manager.confirmTripStarted("Café Central")
    await settleSpeech()
    expect(fake.spoken).toEqual(["Navegación iniciada hacia Café Central."])
    expect(fake.called(fake.session.speaker.speak)[0]?.[1]?.language).toBe("es")
  })

  test("in a language guidance isn't written in, the phone's voice reads the English as English", async () => {
    const fake = fakeSession({language: "fr-FR"})
    const manager = new AudioGuidanceManager(fake.session.speaker, () => {}, () => fake.session.language)
    manager.setAvailable(true)
    manager.setMode("full")
    manager.beginTrip()
    manager.confirmTripStarted("Café Central")
    await settleSpeech()
    expect(fake.spoken).toEqual(["Navigation started to Café Central."])
    expect(fake.called(fake.session.speaker.speak)[0]?.[1]?.language).toBe("en")
  })
})
