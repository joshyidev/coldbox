// Entries saved before schedules and locks were split could have a "schedule"
// lock: a set of weekly windows, outside which the entry was both blocked and
// locked. This turns one into a schedule and a time range lock. The entry
// store converts the saved entries at startup (EntryStore.convertScheduleLocks).

import type { Lock, Schedule, TimeRange } from "@coldbox/shared";
import { InvalidLockError, parseSchedule } from "./locks.ts";
import { compileRanges, complement, toRanges } from "./schedule.ts";

export interface ConvertedScheduleLock {
  schedule: Schedule;
  lock: Lock;
}

/**
 * What a schedule lock with `windows` becomes. The schedule blocks every
 * hour outside the windows, so the text is available at the same hours as
 * before. The time range lock unlocks in the first window: it is one range,
 * so with several windows the entry can be turned off or loosened only in
 * the first, which is tighter than before and never looser.
 */
export function convertScheduleLock(
  windows: readonly [TimeRange, ...TimeRange[]],
): ConvertedScheduleLock {
  return {
    schedule: { type: "weekly", blocks: toRanges(complement(compileRanges(windows))) },
    lock: { type: "timeRange", mode: "unlock", ...windows[0] },
  };
}

/**
 * What `lock`, a stored lock parsed from its JSON, becomes if it is a
 * schedule lock, or undefined if it is any other lock. Throws
 * InvalidLockError for a schedule lock whose windows cannot be read.
 */
export function convertStoredScheduleLock(lock: unknown): ConvertedScheduleLock | undefined {
  if (typeof lock !== "object" || lock === null) return undefined;
  const { type, windows } = lock as { type?: unknown; windows?: unknown };
  if (type !== "schedule") return undefined;
  // A window has the shape a block has now.
  const parsed = parseSchedule({ type: "weekly", blocks: windows });
  const [first, ...rest] = parsed.type === "weekly" ? parsed.blocks : [];
  if (!first) throw new InvalidLockError("A schedule lock needs at least one window.");
  return convertScheduleLock([first, ...rest]);
}
