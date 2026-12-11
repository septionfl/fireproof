// A stored time has one form, the one that Date.prototype.toISOString() writes: UTC, with
// exactly three digits of milliseconds. A time that comes in from outside may be any valid ISO
// instant that is no finer than a millisecond, with Z or with a zone such as +07:00.
// This module builds no Date, so the purity rule of src/app holds to the letter, and what is
// accepted does not depend on the date parser of the runtime.
// The fraction and the zone are each one group that always takes part, so every group is a text:
// the fraction is empty or a point with one to three digits, and the zone is Z or ±hh:mm.
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})((?:\.\d{1,3})?)(Z|[+-]\d{2}:\d{2})$/;

const MINUTES_IN_A_DAY = 1440;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysIn(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

type Day = { year: number; month: number; day: number };

function dayAfter({ year, month, day }: Day): Day {
  if (day < daysIn(year, month)) {
    return { year, month, day: day + 1 };
  }
  return month < 12 ? { year, month: month + 1, day: 1 } : { year: year + 1, month: 1, day: 1 };
}

function dayBefore({ year, month, day }: Day): Day {
  if (day > 1) {
    return { year, month, day: day - 1 };
  }
  return month > 1 ? { year, month: month - 1, day: daysIn(year, month - 1) } : { year: year - 1, month: 12, day: 31 };
}

function digits(value: number, count: number): string {
  return String(value).padStart(count, "0");
}

// The canonical form of an ISO instant, or undefined when the text is none: no such day or time,
// no zone, finer than a millisecond, or a year that has no four digits once it is in UTC.
export function canonicalInstantOf(text: string): string | undefined {
  const match = ISO_INSTANT.exec(text);
  if (match === null) {
    return undefined;
  }
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const [fraction, zoneText] = match.slice(7, 9);
  const [zoneHours, zoneMinutes] = zoneText === "Z" ? [0, 0] : [Number(zoneText.slice(1, 3)), Number(zoneText.slice(4, 6))];
  const isValid =
    month >= 1 && month <= 12 && day >= 1 && day <= daysIn(year, month) && hour <= 23 && minute <= 59 && second <= 59 && zoneHours <= 23 && zoneMinutes <= 59;
  if (!isValid) {
    return undefined;
  }
  // A zone of +07:00 says that the time is seven hours ahead of UTC, so UTC is seven hours less.
  // The zone is less than a day, so the instant is on the same day in UTC, the day before or the
  // day after.
  const zone = (zoneText.startsWith("-") ? -1 : 1) * (zoneHours * 60 + zoneMinutes);
  const minuteOfTheDay = hour * 60 + minute - zone;
  const dayShift = Math.floor(minuteOfTheDay / MINUTES_IN_A_DAY);
  const utcMinute = minuteOfTheDay - dayShift * MINUTES_IN_A_DAY;
  const written = { year, month, day };
  const utc = dayShift === 0 ? written : dayShift > 0 ? dayAfter(written) : dayBefore(written);
  if (utc.year < 0 || utc.year > 9999) {
    return undefined;
  }
  const date = `${digits(utc.year, 4)}-${digits(utc.month, 2)}-${digits(utc.day, 2)}`;
  const time = `${digits(Math.floor(utcMinute / 60), 2)}:${digits(utcMinute % 60, 2)}:${digits(second, 2)}`;
  return `${date}T${time}.${fraction.slice(1).padEnd(3, "0")}Z`;
}

export function isCanonicalInstant(text: string): boolean {
  return canonicalInstantOf(text) === text;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// The day on which a spec was accessed is no instant, so it has no
// canonical form of an instant. It is a valid calendar date in the ISO form, YYYY-MM-DD.
export function isCalendarDate(text: string): boolean {
  const match = ISO_DATE.exec(text);
  if (match === null) {
    return false;
  }
  const [year, month, day] = match.slice(1, 4).map(Number);
  return month >= 1 && month <= 12 && day >= 1 && day <= daysIn(year, month);
}
