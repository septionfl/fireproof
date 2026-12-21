import { expect, test } from "vitest";

import { InstantArithmeticError, canonicalInstantOf, instantAfter, isCalendarDate } from "../../src/app/instant";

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
  // The years 0001 to 9999, by the instant in UTC.
  ["0001-01-01T00:00:00Z", "0001-01-01T00:00:00.000Z"],
  ["0000-12-31T23:59:00-00:01", "0001-01-01T00:00:00.000Z"],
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
  ["an instant in the year 0000", "0000-06-15T12:00:00Z"],
  ["an instant that is in the year 0000 in UTC", "0001-01-01T00:00:00+00:01"],
  ["an instant after the year 9999", "9999-12-31T23:59:59-00:01"],
  ["a year of five digits", "+010000-01-01T00:00:00Z"],
  ["text around an instant", " 2025-11-03T00:00:00Z"],
  ["an instant with a line after it", "2025-11-03T00:00:00Z\n"],
  ["an empty text", ""],
])("%s has no canonical form", (_, text) => {
  expect(canonicalInstantOf(text)).toBeUndefined();
});

// The day on which a spec was accessed is a calendar date and no instant. It is a valid ISO date,
// YYYY-MM-DD, and nothing else.
test.each(["2026-12-09", "2024-02-29", "2000-02-29", "0001-01-01", "9999-12-31"])("%s is a calendar date", (text) => {
  expect(isCalendarDate(text)).toBe(true);
});

test.each([
  ["an instant", "2026-12-09T00:00:00.000Z"],
  ["a date with a time", "2026-12-09T10:00"],
  ["a day before the month", "09-12-2026"],
  ["a date with slashes", "2026/12/09"],
  ["a date without leading zeros", "2026-12-9"],
  ["a year and a month", "2026-12"],
  ["a thirteenth month", "2026-13-01"],
  ["a day zero", "2026-12-00"],
  ["the 31st of a month of 30 days", "2026-11-31"],
  ["the 29th of February in a year that is no leap year", "2026-02-29"],
  ["the 29th of February 1900", "1900-02-29"],
  ["a week date", "2026-W50-3"],
  ["a date with a space after it", "2026-12-09 "],
  ["a date with a line after it", "2026-12-09\n"],
  ["an empty text", ""],
])("%s is no calendar date", (_, text) => {
  expect(isCalendarDate(text)).toBe(false);
});

// A create that is under way, and one whose outcome is not known, may be tried again a number of
// milliseconds after a stored time. Both times are in the canonical form.
test.each<[canonical: string, milliseconds: number, later: string]>([
  ["2026-12-12T03:00:00.000Z", 0, "2026-12-12T03:00:00.000Z"],
  ["2026-12-12T03:00:00.000Z", 60_000, "2026-12-12T03:01:00.000Z"],
  ["2026-12-12T03:00:00.999Z", 1, "2026-12-12T03:00:01.000Z"],
  ["2026-12-12T03:59:59.500Z", 60_000, "2026-12-12T04:00:59.500Z"],
  ["2026-12-31T23:59:30.500Z", 60_000, "2027-01-01T00:00:30.500Z"],
  ["2024-02-28T23:59:59.999Z", 1, "2024-02-29T00:00:00.000Z"],
  ["2025-02-28T23:59:59.999Z", 1, "2025-03-01T00:00:00.000Z"],
  ["2026-12-12T00:00:00.000Z", 172_800_000, "2026-12-14T00:00:00.000Z"],
])("%s and %i milliseconds is %s", (canonical, milliseconds, later) => {
  expect(instantAfter(canonical, milliseconds)).toBe(later);
  expect(new Date(Date.parse(canonical) + milliseconds).toISOString()).toBe(later);
});

test.each<[name: string, text: string, milliseconds: number]>([
  ["an instant that is not in the canonical form", "2026-12-12T03:00:00Z", 60_000],
  ["a text that is no instant", "soon", 60_000],
  ["a negative number of milliseconds", "2026-12-12T03:00:00.000Z", -1],
  ["half a millisecond", "2026-12-12T03:00:00.000Z", 0.5],
  ["a time after the year 9999", "9999-12-31T23:59:59.999Z", 1],
])("no later instant is given for %s", (_, text, milliseconds) => {
  expect(() => instantAfter(text, milliseconds)).toThrow(InstantArithmeticError);
});
