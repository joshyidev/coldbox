// The lock engine. `evaluateLock` decides whether an entry is unlocked, and
// `decide` applies the access rules to every action on an entry. Both are
// pure: they take the time as an argument, so tests can use a fake clock.

import {
  SCHEDULE_MAX_WINDOWS,
  type Lock,
  type ScheduleWindow,
  type Weekday,
} from "@coldbox/shared";
import { compileSchedule, isWithin, scheduleAt, SEARCH_LIMIT_MS } from "./schedule.ts";

/** A lock's settings and whether it is on. */
export interface LockState {
  lock: Lock;
  on: boolean;
}

/** The state of a new entry, and of every entry before locks existed. */
export const NO_LOCK: LockState = { lock: { type: "none" }, on: false };

/** The moment a decision is made at, and the time zone schedules follow. */
export interface LockClock {
  /** Milliseconds since the epoch. */
  now: number;
  timeZone: string;
}

/** Same as the shared `LockStatus`, with `changesAt` as epoch milliseconds. */
export interface LockEvaluation {
  on: boolean;
  unlocked: boolean;
  canTurnOff: boolean;
  canTurnOn: boolean;
  changesAt: number | undefined;
}

/**
 * Decides whether the entry is unlocked. It is unlocked when its lock is off,
 * or when a schedule lock is on and the time is inside one of its windows.
 * An until-date lock is off once its date has passed.
 */
export function evaluateLock({ lock, on }: LockState, { now, timeZone }: LockClock): LockEvaluation {
  switch (lock.type) {
    case "none":
      return { on: false, unlocked: true, canTurnOff: false, canTurnOn: false, changesAt: undefined };
    case "schedule": {
      if (!on) {
        return { on: false, unlocked: true, canTurnOff: false, canTurnOn: true, changesAt: undefined };
      }
      const { inside, changesAt } = scheduleAt(compileSchedule(lock.windows), now, timeZone);
      return { on: true, unlocked: inside, canTurnOff: inside, canTurnOn: false, changesAt };
    }
    case "until": {
      // It turns off by itself when the date passes, so it is never turned
      // off by hand. Turning it back on takes a new date (a setLock).
      const until = Date.parse(lock.until);
      const isOn = on && now < until;
      return {
        on: isOn,
        unlocked: !isOn,
        canTurnOff: false,
        canTurnOn: !on && now < until,
        changesAt: isOn ? until : undefined,
      };
    }
  }
}

export type EntryAction =
  | { type: "reveal" }
  | { type: "editText" }
  | { type: "rename" }
  | { type: "delete" }
  | { type: "turnOff" }
  | { type: "turnOn" }
  /** Set a new lock or change the current one's settings; this turns it on. */
  | { type: "setLock"; lock: Lock };

export type Decision =
  | { allowed: true; state: LockState }
  | {
      allowed: false;
      /** 400: the new lock is invalid. 409: nothing to do it with. 423: the entry is locked. */
      status: 400 | 409 | 423;
      reason: string;
      /** When the entry next unlocks by itself, for a 423. */
      unlocksAt?: number;
    };

/**
 * Applies the access rules to `action` on an entry in `state`. When the
 * action is allowed, the result carries the lock state after it.
 *
 * Adding an entry is always allowed: a new entry starts from NO_LOCK, which
 * is unlocked, so it is decided as a setLock from there.
 */
export function decide(state: LockState, action: EntryAction, clock: LockClock): Decision {
  const now = evaluateLock(state, clock);
  const allow = (next: LockState = state): Decision => ({ allowed: true, state: next });
  const locked = (reason: string): Decision => ({
    allowed: false,
    status: 423,
    reason: `${reason} ${whatItNeeds(state.lock, now, clock)}`,
    ...(now.changesAt !== undefined && { unlocksAt: now.changesAt }),
  });

  switch (action.type) {
    case "rename":
      // The name is never hidden, so renaming gets past nothing.
      return allow();

    case "reveal":
      return now.unlocked ? allow() : locked("This entry is locked.");
    case "editText":
      return now.unlocked ? allow() : locked("The text can only be edited while the entry is unlocked.");
    case "delete":
      return now.unlocked ? allow() : locked("The entry can only be deleted while it is unlocked.");

    case "turnOff":
      if (!now.on) return allow();
      if (now.canTurnOff) return allow({ lock: state.lock, on: false });
      return locked(
        state.lock.type === "until"
          ? "This lock turns off by itself when its date passes."
          : "The lock can only be turned off inside one of its windows.",
      );

    case "turnOn":
      if (now.on) return allow();
      if (now.canTurnOn) return allow({ lock: state.lock, on: true });
      return {
        allowed: false,
        status: 409,
        reason:
          state.lock.type === "none"
            ? "This entry has no lock to turn on. Set one instead."
            : "The lock's date has passed. Set a new date in the future to turn it back on.",
      };

    case "setLock": {
      const problem = problemWithNewLock(action.lock, clock);
      if (problem) return { allowed: false, status: 400, reason: problem };
      const next: LockState = { lock: action.lock, on: action.lock.type !== "none" };
      if (now.unlocked || isTighter(action.lock, state.lock)) return allow(next);
      return locked(loosenRefusal(state.lock, action.lock));
    }
  }
}

/** Whether `next` restricts at least as much as `current`, without changing type. */
export function isTighter(next: Lock, current: Lock): boolean {
  if (next.type === "none" || current.type === "none") return next.type === current.type;
  if (next.type === "schedule" && current.type === "schedule") {
    return isWithin(compileSchedule(next.windows), compileSchedule(current.windows));
  }
  if (next.type === "until" && current.type === "until") {
    return Date.parse(next.until) >= Date.parse(current.until);
  }
  return false;
}

/**
 * Why `lock` cannot be set at `clock.now`, or undefined if it can. A lock
 * must leave the entry able to unlock later: a schedule needs a window to
 * come, and a date must be in the future.
 */
function problemWithNewLock(lock: Lock, { now, timeZone }: LockClock): string | undefined {
  switch (lock.type) {
    case "none":
      return undefined;
    case "schedule": {
      const { inside, changesAt } = scheduleAt(compileSchedule(lock.windows), now, timeZone);
      return inside || changesAt !== undefined
        ? undefined
        : "This schedule has no window coming up, so the entry could never be unlocked.";
    }
    case "until":
      return Date.parse(lock.until) > now ? undefined : "The date must be in the future.";
  }
}

function loosenRefusal(current: Lock, next: Lock): string {
  if (next.type !== current.type) {
    return "The lock can only be removed or changed to another type while the entry is unlocked.";
  }
  return current.type === "schedule"
    ? "While the entry is locked, windows can only be removed or shortened, not added, lengthened or moved."
    : "While the entry is locked, the date can only be moved later.";
}

/** What a locked entry is waiting for, as a sentence. */
function whatItNeeds(lock: Lock, now: LockEvaluation, { timeZone }: LockClock): string {
  if (now.changesAt === undefined) {
    return `No window opens in the next ${SEARCH_LIMIT_MS / (7 * 24 * 60 * 60_000)} weeks.`;
  }
  const when = formatInstant(now.changesAt, timeZone);
  return lock.type === "schedule" ? `The next window opens ${when}.` : `It unlocks ${when}.`;
}

const instantFormats = new Map<string, Intl.DateTimeFormat>();

/** For example "Tue, Dec 1, 2026, 22:00 EST". */
export function formatInstant(t: number, timeZone: string): string {
  let format = instantFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    });
    instantFormats.set(timeZone, format);
  }
  return format.format(t);
}

/** Thrown for a lock that is malformed; the message says what is wrong. */
export class InvalidLockError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "InvalidLockError";
  }
}

const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Checks that `input` is a well-formed lock and returns it in its stored
 * form: days sorted without repeats, and the date as a UTC ISO string.
 * Throws InvalidLockError otherwise. Whether the lock may be set now is
 * `decide`'s question, not this one's.
 */
export function parseLock(input: unknown): Lock {
  if (!isRecord(input) || typeof input.type !== "string") {
    throw new InvalidLockError('A lock needs a type: "none", "schedule" or "until".');
  }
  switch (input.type) {
    case "none":
      allowOnly(input, ["type"]);
      return { type: "none" };
    case "schedule": {
      allowOnly(input, ["type", "windows"]);
      const { windows } = input;
      if (!Array.isArray(windows) || windows.length === 0) {
        throw new InvalidLockError("A schedule needs at least one window.");
      }
      if (windows.length > SCHEDULE_MAX_WINDOWS) {
        throw new InvalidLockError(`A schedule can have at most ${SCHEDULE_MAX_WINDOWS} windows.`);
      }
      return { type: "schedule", windows: windows.map(parseWindow) };
    }
    case "until": {
      allowOnly(input, ["type", "until"]);
      const { until } = input;
      const t = typeof until === "string" && ISO_INSTANT.test(until) ? Date.parse(until) : NaN;
      if (Number.isNaN(t)) {
        throw new InvalidLockError(
          "The date must be an ISO 8601 time with a UTC offset, such as 2026-12-31T09:00:00Z.",
        );
      }
      return { type: "until", until: new Date(t).toISOString() };
    }
    default:
      throw new InvalidLockError('The lock type must be "none", "schedule" or "until".');
  }
}

function parseWindow(input: unknown, index: number): ScheduleWindow {
  const which = `Window ${index + 1}`;
  if (!isRecord(input)) throw new InvalidLockError(`${which} must be an object.`);
  allowOnly(input, ["days", "start", "end"], which);
  const { days, start, end } = input;
  if (
    !Array.isArray(days) ||
    days.length === 0 ||
    !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
  ) {
    throw new InvalidLockError(`${which} needs at least one day, each from 0 (Sunday) to 6 (Saturday).`);
  }
  for (const [label, time] of [["start", start], ["end", end]] as const) {
    if (typeof time !== "string" || !CLOCK_TIME.test(time)) {
      throw new InvalidLockError(`${which} needs a ${label} time as HH:MM, from 00:00 to 23:59.`);
    }
  }
  return {
    days: [...new Set(days as Weekday[])].sort((a, b) => a - b),
    start: start as string,
    end: end as string,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function allowOnly(input: Record<string, unknown>, keys: readonly string[], what = "The lock"): void {
  const extra = Object.keys(input).find((key) => !keys.includes(key));
  if (extra !== undefined) {
    throw new InvalidLockError(`${what} has an unknown field "${extra.slice(0, 40)}".`);
  }
}
