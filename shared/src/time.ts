// Wall-clock time in a named time zone, using only the built-in Intl API.

const wallClockFormats = new Map<string, Intl.DateTimeFormat>();

function wallClockFormat(timeZone: string): Intl.DateTimeFormat {
  let format = wallClockFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    wallClockFormats.set(timeZone, format);
  }
  return format;
}

/**
 * The IANA name of `timeZone` (case and aliases resolved), or undefined if
 * this runtime does not know it.
 */
export function canonicalTimeZone(timeZone: string): string | undefined {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/**
 * Milliseconds to add to the instant `t` (ms since the epoch) to get its
 * wall-clock time in `timeZone`, read as if it were UTC.
 */
export function timeZoneOffset(t: number, timeZone: string): number {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of wallClockFormat(timeZone).formatToParts(t)) {
    const value = Number(part.value);
    if (part.type === "year") year = value;
    else if (part.type === "month") month = value;
    else if (part.type === "day") day = value;
    else if (part.type === "hour") hour = value;
    else if (part.type === "minute") minute = value;
    else if (part.type === "second") second = value;
  }
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  // The formatter drops milliseconds, so compare against the whole second.
  return wallAsUtc - Math.floor(t / 1000) * 1000;
}

/**
 * The instant at which the wall clock in `timeZone` reads `value`, a
 * "YYYY-MM-DDTHH:MM" string as an `<input type="datetime-local">` gives it.
 * A time skipped by a daylight-saving change gives a nearby instant. Returns
 * NaN for a malformed value.
 */
export function zonedDateTimeToInstant(value: string, timeZone: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return NaN;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  // The offset depends on the instant being looked for, so guess with the
  // offset at the wall time read as UTC, then correct with the offset there.
  const guess = wallAsUtc - timeZoneOffset(wallAsUtc, timeZone);
  return wallAsUtc - timeZoneOffset(guess, timeZone);
}

/** The reverse of `zonedDateTimeToInstant`: "YYYY-MM-DDTHH:MM" in `timeZone`. */
export function instantToZonedDateTime(t: number, timeZone: string): string {
  return new Date(t + timeZoneOffset(t, timeZone)).toISOString().slice(0, 16);
}

/** A length of time in words, such as "1 day 2 hours" or "45 minutes". */
export function formatMinutes(total: number): string {
  const units: [number, string][] = [
    [Math.floor(total / (24 * 60)), "day"],
    [Math.floor((total % (24 * 60)) / 60), "hour"],
    [total % 60, "minute"],
  ];
  const parts = units
    .filter(([n]) => n > 0)
    .map(([n, unit]) => `${n} ${unit}${n === 1 ? "" : "s"}`);
  return parts.length > 0 ? parts.join(" ") : "0 minutes";
}
