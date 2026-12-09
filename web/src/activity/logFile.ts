// The activity log as a file to download: plain text, with one line of text
// for each line of the log. The page says what a line holds
// (ActivityPage.tsx); this is the file's form only.

import { instantToZonedDateTime, timeZoneOffset } from "@coldbox/shared";

/** One line of the log, as the file holds it. */
export interface LogFileLine {
  /** ISO 8601 timestamp. */
  at: string;
  /** The entry's name, or nothing for a line about no single entry. */
  entry: string;
  /** What happened, in a few words. */
  event: string;
  /** More about it, or nothing. */
  detail: string;
}

/**
 * A file of `lines`, in the order given, with the name to save it under. Each
 * reads as in
 *
 *     2026-12-08 14:32:07  Bank account: Lock changed — None → 3 random words
 *
 * under a heading that names `timeZone`, the zone the times are wall-clock
 * times in. `madeAt` (epoch milliseconds) goes into the name, as in
 * "coldbox-activity-2026-12-08-1432.txt".
 */
export function logFile(
  lines: LogFileLine[],
  timeZone: string,
  madeAt: number,
): { name: string; contents: Blob } {
  const text = [
    "Coldbox activity log",
    `Times are in ${timeZone}.`,
    "",
    ...lines.map(({ at, entry, event, detail }) => {
      const about = entry && `${oneLine(entry)}: `;
      const more = detail && ` — ${oneLine(detail)}`;
      return `${wallClock(Date.parse(at), timeZone)}  ${about}${event}${more}`;
    }),
  ];
  const stamp = instantToZonedDateTime(madeAt, timeZone).replace("T", "-").replace(":", "");
  return {
    name: `coldbox-activity-${stamp}.txt`,
    contents: new Blob([text.map((line) => `${line}\n`).join("")], {
      type: "text/plain;charset=utf-8",
    }),
  };
}

/** An instant as "YYYY-MM-DD HH:MM:SS" on the wall clock in `timeZone`. */
function wallClock(t: number, timeZone: string): string {
  return new Date(t + timeZoneOffset(t, timeZone)).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * `value` with a space for each line break in it, so that a name with one,
 * which a backup file can bring in, does not look like a line of the log.
 */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}
