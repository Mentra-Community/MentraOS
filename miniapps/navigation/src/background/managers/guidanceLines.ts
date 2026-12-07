/**
 * Spoken guidance in the person's language (`session.language`): English, Spanish or Ukrainian; any other is English.
 * The turn instruction inside a phrase ("turn left onto Main St") is the navigation engine's own text.
 */

import {inLanguage} from "@mentra/miniapp/background"

export type GuidanceLines = {
  started: (destination: string) => string
  rerouting: string
  offRouteRerouting: string
  offRoute: string
  arrived: (destination: string, side: "left" | "right" | null) => string
  approaching: string
  destinationIn: (distance: string) => string
  inDistance: (distance: string, instruction: string) => string
  now: (instruction: string) => string
  crossNow: string
  turnAroundNow: string
  feet: (n: number) => string
  miles: (n: string, one: boolean) => string
  meters: (n: number) => string
  kilometers: (n: string, one: boolean) => string
}

const LINES: {en: GuidanceLines; es: GuidanceLines; uk: GuidanceLines} = {
  en: {
    started: (d) => (d ? `Navigation started to ${d}.` : "Navigation started."),
    rerouting: "Rerouting.",
    offRouteRerouting: "Off route. Rerouting.",
    offRoute: "You are off route. Go back to the route.",
    arrived: (d, side) => {
      const where = side ? `, on your ${side}` : ""
      return d ? `You have arrived at ${d}${where}.` : `You have arrived${where}.`
    },
    approaching: "Approaching your destination.",
    destinationIn: (distance) => `Destination in ${distance}.`,
    inDistance: (distance, instruction) => `In ${distance}, ${instruction}.`,
    now: (instruction) => `${instruction} now.`,
    crossNow: "Cross the street now.",
    turnAroundNow: "Turn around now.",
    feet: (n) => `${n} feet`,
    miles: (n, one) => `${n} ${one ? "mile" : "miles"}`,
    meters: (n) => `${n} meters`,
    kilometers: (n, one) => `${n} ${one ? "kilometer" : "kilometers"}`,
  },
  es: {
    started: (d) => (d ? `Navegación iniciada hacia ${d}.` : "Navegación iniciada."),
    rerouting: "Recalculando la ruta.",
    offRouteRerouting: "Fuera de la ruta. Recalculando.",
    offRoute: "Estás fuera de la ruta. Vuelve a la ruta.",
    arrived: (d, side) => {
      const where = side ? `, a tu ${side === "left" ? "izquierda" : "derecha"}` : ""
      return d ? `Has llegado a ${d}${where}.` : `Has llegado${where}.`
    },
    approaching: "Te acercas a tu destino.",
    destinationIn: (distance) => `Destino a ${distance}.`,
    inDistance: (distance, instruction) => `En ${distance}, ${instruction}.`,
    now: (instruction) => `${instruction} ahora.`,
    crossNow: "Cruza la calle ahora.",
    turnAroundNow: "Da la vuelta ahora.",
    feet: (n) => `${n} pies`,
    miles: (n, one) => `${n} ${one ? "milla" : "millas"}`,
    meters: (n) => `${n} metros`,
    kilometers: (n, one) => `${n} ${one ? "kilómetro" : "kilómetros"}`,
  },
  uk: {
    started: (d) => (d ? `Навігацію до ${d} розпочато.` : "Навігацію розпочато."),
    rerouting: "Перебудовую маршрут.",
    offRouteRerouting: "Ви зійшли з маршруту. Перебудовую.",
    offRoute: "Ви зійшли з маршруту. Поверніться на маршрут.",
    arrived: (d, side) => {
      const where = side ? `, ${side === "left" ? "ліворуч" : "праворуч"}` : ""
      return d ? `Ви прибули до ${d}${where}.` : `Ви прибули${where}.`
    },
    approaching: "Ви наближаєтеся до місця призначення.",
    destinationIn: (distance) => `До місця призначення ${distance}.`,
    inDistance: (distance, instruction) => `Через ${distance} ${instruction}.`,
    now: (instruction) => `${instruction} зараз.`,
    crossNow: "Перейдіть вулицю зараз.",
    turnAroundNow: "Розверніться зараз.",
    // Feet and meters are always rounded to a multiple of 5 or 10 ("50 метрів"); miles and kilometers always have
    // a decimal ("1.2 кілометра"), which takes the genitive singular.
    feet: (n) => `${n} футів`,
    miles: (n) => `${n} милі`,
    meters: (n) => `${n} метрів`,
    kilometers: (n) => `${n} кілометра`,
  },
}

/** The guidance in `language` (`session.language`). */
export function guidanceLines(language: string | null | undefined): GuidanceLines {
  return inLanguage(LINES, language)
}

/** The language guidance is spoken in for the person's (`session.language`): theirs if it has lines, else English. */
export function guidanceLanguage(language: string | null | undefined): string {
  return inLanguage({en: "en", es: "es", uk: "uk"}, language)
}
