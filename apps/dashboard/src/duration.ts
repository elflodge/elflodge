import * as Duration from "effect/Duration";

import { LANGUAGE } from "./format.ts";

// Job routes load this separately so the shared formatters do not pull Duration into the entry.
function wholeDuration(seconds: number): Duration.Duration {
  return Duration.seconds(Math.max(0, Math.floor(seconds)));
}

/** An elapsed length in whole seconds, such as "1h 2m 3s". */
export function duration(seconds: number): string {
  const value = wholeDuration(seconds);
  return Duration.isZero(value) ? "0s" : Duration.format(value);
}

function spokenUnit(unit: "day" | "hour" | "minute" | "second") {
  return new Intl.NumberFormat(LANGUAGE, { style: "unit", unit, unitDisplay: "long" });
}

// The timeout meter spells out its units. Intl.DurationFormat needs a newer Firefox and Chromium.
const DAYS = spokenUnit("day");
const HOURS = spokenUnit("hour");
const MINUTES = spokenUnit("minute");
const SECONDS = spokenUnit("second");
const UNITS = new Intl.ListFormat(LANGUAGE, { type: "unit" });

export function spokenDuration(seconds: number): string {
  const { days, hours, minutes, seconds: remaining } = Duration.parts(wholeDuration(seconds));
  const parts = [];
  if (days) parts.push(DAYS.format(days));
  if (hours) parts.push(HOURS.format(hours));
  if (minutes) parts.push(MINUTES.format(minutes));
  if (remaining || !parts.length) parts.push(SECONDS.format(remaining));
  return UNITS.format(parts);
}
