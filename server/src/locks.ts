// The lock engine. `evaluateLock` decides whether an entry is unlocked, and
// `decide` applies the access rules to every action on an entry. Both are
// pure: they take the time as an argument, so tests can use a fake clock.

import {
  DELAY_MAX_MINUTES,
  formatMinutes,
  RANDOM_TEXT_MAX_WORDS,
  SCHEDULE_MAX_WINDOWS,
  type Lock,
  type LockType,
  type ScheduleWindow,
  type Weekday,
} from "@coldbox/shared";
import { compileSchedule, isWithin, scheduleAt, SEARCH_LIMIT_MS } from "./schedule.ts";

const MINUTE = 60_000;

/**
 * A step toward turning a lock off that is kept in memory only, never in the
 * database, so a restart drops it.
 */
export type PendingTurnOff =
  /** A random text lock's challenge: the words the owner was last shown. */
  | { type: "challenge"; words: readonly string[] }
  /** A delay lock's running wait, which ends at `endsAt` on the monotonic clock. */
  | { type: "wait"; endsAt: number };

/** A lock's settings, whether it is on, and any step toward turning it off. */
export interface LockState {
  lock: Lock;
  on: boolean;
  pending?: PendingTurnOff;
}

/** The state of a new entry, and of every entry before locks existed. */
export const NO_LOCK: LockState = { lock: { type: "none" }, on: false };

/** The moment a decision is made at, and the time zone schedules follow. */
export interface LockClock {
  /** Wall-clock milliseconds since the epoch. Schedules and dates follow it. */
  now: number;
  /**
   * Milliseconds on a monotonic clock, which changing the system clock does
   * not move. Delay waits run on it.
   */
  monotonic: number;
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
 * The state with a delay lock's finished wait applied: the lock is off.
 * Returns `state` itself when there is nothing to apply, so a caller can
 * tell whether the stored state needs saving.
 */
export function settleLock(state: LockState, { monotonic }: LockClock): LockState {
  const { lock, on, pending } = state;
  if (lock.type === "delay" && on && pending?.type === "wait" && monotonic >= pending.endsAt) {
    return { lock, on: false };
  }
  return state;
}

/**
 * Decides whether the entry is unlocked. It is unlocked when its lock is off,
 * or when a schedule lock is on and the time is inside one of its windows.
 * An until-date lock is off once its date has passed, and a delay lock once
 * its wait has ended.
 */
export function evaluateLock(state: LockState, clock: LockClock): LockEvaluation {
  const { lock, on, pending } = settleLock(state, clock);
  const { now, timeZone } = clock;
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
    case "randomText":
      // Typing a challenge's words turns it off, which can start at any time.
      return { on, unlocked: !on, canTurnOff: on, canTurnOn: !on, changesAt: undefined };
    case "delay": {
      // The wait's end is shown on the wall clock, but only the monotonic
      // clock decides when it comes.
      const waitEndsAt =
        on && pending?.type === "wait" ? now + (pending.endsAt - clock.monotonic) : undefined;
      return {
        on,
        unlocked: !on,
        canTurnOff: on && waitEndsAt === undefined,
        canTurnOn: !on,
        changesAt: waitEndsAt,
      };
    }
  }
}

export type EntryAction =
  | { type: "reveal" }
  | { type: "editText" }
  | { type: "rename" }
  | { type: "delete" }
  /**
   * Turn the lock off, or start to: a delay lock starts its wait. A random
   * text lock needs `answer`, the current challenge's words as typed.
   */
  | { type: "turnOff"; answer?: string }
  /**
   * Turn the lock back on. A lock that is already on stays on, and loses any
   * challenge or running wait.
   */
  | { type: "turnOn" }
  /** Set a new lock or change the current one's settings; this turns it on. */
  | { type: "setLock"; lock: Lock }
  /**
   * Show a random text lock's owner new words to type, which replace any
   * shown before. The caller draws them, so this stays pure.
   */
  | { type: "startChallenge"; words: readonly string[] };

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
 * Applies the access rules to `action` on an entry in `current`. When the
 * action is allowed, the result carries the lock state after it.
 *
 * Adding an entry is always allowed: a new entry starts from NO_LOCK, which
 * is unlocked, so it is decided as a setLock from there.
 */
export function decide(current: LockState, action: EntryAction, clock: LockClock): Decision {
  const state = settleLock(current, clock);
  const now = evaluateLock(state, clock);
  const allow = (next: LockState = state): Decision => ({ allowed: true, state: next });
  const locked = (reason: string, needs = whatItNeeds(state, now, clock)): Decision => ({
    allowed: false,
    status: 423,
    reason: `${reason} ${needs}`,
    ...(now.changesAt !== undefined && { unlocksAt: now.changesAt }),
  });
  const conflict = (reason: string): Decision => ({ allowed: false, status: 409, reason });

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

    case "turnOff": {
      if (!now.on) return allow();
      const { lock, pending } = state;
      switch (lock.type) {
        case "none":
          return allow();
        case "schedule":
          return now.canTurnOff
            ? allow({ lock, on: false })
            : locked("The lock can only be turned off inside one of its windows.");
        case "until":
          return locked("This lock turns off by itself when its date passes.");
        case "randomText":
          if (pending?.type !== "challenge") {
            return locked("There are no words to check the answer against.", "Ask for new words first.");
          }
          return matchesWords(action.answer, pending.words)
            ? allow({ lock, on: false })
            : locked("The words did not match.", "Each attempt needs new words.");
        case "delay":
          // Asking again while the wait runs changes nothing.
          if (pending?.type === "wait") return allow();
          return allow({
            lock,
            on: true,
            pending: { type: "wait", endsAt: clock.monotonic + lock.minutes * MINUTE },
          });
      }
    }

    case "turnOn":
      if (now.on || now.canTurnOn) return allow({ lock: state.lock, on: true });
      return conflict(
        state.lock.type === "none"
          ? "This entry has no lock to turn on. Set one instead."
          : "The lock's date has passed. Set a new date in the future to turn it back on.",
      );

    case "setLock": {
      const problem = problemWithNewLock(action.lock, clock);
      if (problem) return { allowed: false, status: 400, reason: problem };
      const next: LockState = { lock: action.lock, on: action.lock.type !== "none" };
      if (now.unlocked || isTighter(action.lock, state.lock)) return allow(next);
      return locked(loosenRefusal(state.lock, action.lock));
    }

    case "startChallenge":
      if (state.lock.type !== "randomText") return conflict("Only a random text lock has words to type.");
      if (!now.on) return conflict("The lock is already off.");
      return allow({ lock: state.lock, on: true, pending: { type: "challenge", words: action.words } });
  }
}

/**
 * Whether `answer` is `words` typed out: the same words in the same order.
 * Spaces between and around them do not count, but case does.
 */
export function matchesWords(answer: string | undefined, words: readonly string[]): boolean {
  if (answer === undefined) return false;
  const typed = answer.trim().split(/\s+/);
  return typed.length === words.length && typed.every((word, i) => word === words[i]);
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
  if (next.type === "randomText" && current.type === "randomText") {
    return next.words >= current.words;
  }
  if (next.type === "delay" && current.type === "delay") {
    return next.minutes >= current.minutes;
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
    case "randomText":
    case "delay":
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
  switch (current.type) {
    case "schedule":
      return "While the entry is locked, windows can only be removed or shortened, not added, lengthened or moved.";
    case "until":
      return "While the entry is locked, the date can only be moved later.";
    case "randomText":
      return "While the entry is locked, the number of words can only be raised.";
    case "delay":
      return "While the entry is locked, the wait can only be made longer.";
    case "none":
      // Never reached: a lock of type none is always unlocked.
      return "The lock cannot be changed now.";
  }
}

/** What a locked entry is waiting for, as a sentence. */
function whatItNeeds({ lock }: LockState, now: LockEvaluation, { timeZone }: LockClock): string {
  const when = now.changesAt === undefined ? undefined : formatInstant(now.changesAt, timeZone);
  switch (lock.type) {
    case "none":
      return "";
    case "schedule":
      return when === undefined
        ? `No window opens in the next ${SEARCH_LIMIT_MS / (7 * 24 * 60 * MINUTE)} weeks.`
        : `The next window opens ${when}.`;
    case "until":
      return `It unlocks ${when}.`;
    case "randomText":
      return `Typing ${lock.words} random ${lock.words === 1 ? "word" : "words"} turns the lock off.`;
    case "delay":
      return when === undefined
        ? `Asking to turn the lock off starts a wait of ${formatMinutes(lock.minutes)}.`
        : `The wait ends ${when}.`;
  }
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

const LOCK_TYPES: readonly LockType[] = ["none", "schedule", "until", "randomText", "delay"];
const LOCK_TYPE_LIST = `${LOCK_TYPES.slice(0, -1)
  .map((t) => `"${t}"`)
  .join(", ")} or "${LOCK_TYPES.at(-1)}"`;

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
    throw new InvalidLockError(`A lock needs a type: ${LOCK_TYPE_LIST}.`);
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
    case "randomText": {
      allowOnly(input, ["type", "words"]);
      const { words } = input;
      if (!isWholeNumberIn(words, 1, RANDOM_TEXT_MAX_WORDS)) {
        throw new InvalidLockError(
          `A random text lock needs a whole number of words from 1 to ${RANDOM_TEXT_MAX_WORDS}.`,
        );
      }
      return { type: "randomText", words };
    }
    case "delay": {
      allowOnly(input, ["type", "minutes"]);
      const { minutes } = input;
      if (!isWholeNumberIn(minutes, 1, DELAY_MAX_MINUTES)) {
        throw new InvalidLockError(
          `A delay lock needs a wait of a whole number of minutes, from 1 to ${DELAY_MAX_MINUTES} (${formatMinutes(DELAY_MAX_MINUTES)}).`,
        );
      }
      return { type: "delay", minutes };
    }
    default:
      throw new InvalidLockError(`The lock type must be ${LOCK_TYPE_LIST}.`);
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

function isWholeNumberIn(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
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
