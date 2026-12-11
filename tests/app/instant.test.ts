import { expect, test } from "vitest";

import { canonicalInstantOf } from "../../src/app/instant";

// The canonical form of a time is the one that Date.prototype.toISOString() writes: UTC, with
// exactly three digits of milliseconds. An ISO instant with a zone and at most three digits of a
// second has that form.
const INSTANTS: [text: string, canonical: string][] = [
  ["2025-11-03T00:00:00.000Z", "2025-11-03T00:00:00.000Z"],
  ["2025-11-03T00:00:00Z", "2025-11-03T00:00:00.000Z"],
  ["2025-11-03T00:00:00.0Z", "2025-11-03T00:00:00.000Z"],
  ["2025-11-03T00:00:00.00Z", "2025-11-03T00:00:00.000Z"],
  ["2025-11-03T00:00:00.5Z", "2025-11-03T00:00:00.500Z"],
  ["2025-11-03T00:00:00.12Z", "2025-11-03T00:00:00.120Z"],
  ["2025-11-03T23:59:59.999Z", "2025-11-03T23:59:59.999Z"],
  ["2025-11-03T00:00:00+00:00", "2025-11-03T00:00:00.000Z"],
  ["2025-11-03T00:00:00-00:00", "2025-11-03T00:00:00.000Z"],
  ["2025-11-03T07:00:00+07:00", "2025-11-03T00:00:00.000Z"],
  ["2025-11-02T19:00:00-05:00", "2025-11-03T00:00:00.000Z"],
  ["2025-11-03T05:30:00.25+05:30", "2025-11-03T00:00:00.250Z"],
  ["2025-11-03T12:00:00+14:00", "2025-11-02T22:00:00.000Z"],
  // The zone moves the instant into the day, the month or the year before or after.
  ["2025-03-01T00:30:00+01:00", "2025-02-28T23:30:00.000Z"],
  ["2024-03-01T00:30:00+01:00", "2024-02-29T23:30:00.000Z"],
  ["2025-01-01T00:00:00+00:01", "2024-12-31T23:59:00.000Z"],
  ["2025-12-31T23:59:59.999-00:01", "2026-01-01T00:00:59.999Z"],
  ["2024-02-28T23:30:00-01:00", "2024-02-29T00:30:00.000Z"],
  ["2025-04-30T23:00:00-02:00", "2025-05-01T01:00:00.000Z"],
  // A leap day: every fourth year, not every hundredth, and every four hundredth after all.
  ["2024-02-29T12:00:00Z", "2024-02-29T12:00:00.000Z"],
  ["2000-02-29T12:00:00Z", "2000-02-29T12:00:00.000Z"],
  ["0000-01-01T00:00:00Z", "0000-01-01T00:00:00.000Z"],
  ["9999-12-31T23:59:59.999Z", "9999-12-31T23:59:59.999Z"],
];

test.each(INSTANTS)("the canonical form of %s is %s", (text, canonical) => {
  expect(canonicalInstantOf(text)).toBe(canonical);
});

// The canonical form is a fixed point of both: of this function and of toISOString.
test.each(INSTANTS)("the canonical form of %s is what toISOString writes for it", (_, canonical) => {
  expect(canonicalInstantOf(canonical)).toBe(canonical);
  expect(new Date(canonical).toISOString()).toBe(canonical);
});

test.each([
  ["a date without a time", "2025-11-03"],
  ["a time without seconds", "2025-11-03T00:00Z"],
  ["a time without a zone", "2025-11-03T00:00:00"],
  ["a space in the place of the T", "2025-11-03 00:00:00Z"],
  ["a lower-case t and z", "2025-11-03t00:00:00z"],
  ["four digits of a second", "2025-11-03T00:00:00.0000Z"],
  ["microseconds", "2025-11-03T00:00:00.000001Z"],
  ["a point without digits", "2025-11-03T00:00:00.Z"],
  ["a zone without a colon", "2025-11-03T07:00:00+0700"],
  ["a zone of hours only", "2025-11-03T07:00:00+07"],
  ["a thirteenth month", "2025-13-01T00:00:00Z"],
  ["a month zero", "2025-00-10T00:00:00Z"],
  ["a day zero", "2025-11-00T00:00:00Z"],
  ["the 31st of a month of 30 days", "2025-04-31T00:00:00Z"],
  ["the 29th of February in a year that is no leap year", "2025-02-29T00:00:00Z"],
  ["the 29th of February 1900", "1900-02-29T00:00:00Z"],
  ["hour 24", "2025-11-03T24:00:00Z"],
  ["minute 60", "2025-11-03T23:60:00Z"],
  ["a leap second", "2025-11-03T23:59:60Z"],
  ["a zone of 24 hours", "2025-11-03T00:00:00+24:00"],
  ["a zone with minute 60", "2025-11-03T00:00:00+07:60"],
  ["an instant before the year 0000", "0000-01-01T00:00:00+00:01"],
  ["an instant after the year 9999", "9999-12-31T23:59:59-00:01"],
  ["a year of five digits", "+010000-01-01T00:00:00Z"],
  ["text around an instant", " 2025-11-03T00:00:00Z"],
  ["an instant with a line after it", "2025-11-03T00:00:00Z\n"],
  ["an empty text", ""],
])("%s has no canonical form", (_, text) => {
  expect(canonicalInstantOf(text)).toBeUndefined();
});
