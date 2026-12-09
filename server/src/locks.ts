// The lock engine. `evaluateLock` works out whether an entry is blocked (its
// text is withheld) and whether it is locked (it cannot be turned off or
// loosened), and `decide` applies the access rules to every action on an
// entry. Both are pure: they take the time as an argument, so tests can use a
// fake clock.

import {
  DELAY_MAX_MINUTES,
  formatMinutes,
  RANDOM_TEXT_MAX_WORDS,
  SCHEDULE_MAX_BLOCKS,
  type Lock,
  type LockType,
  type Schedule,
  type ScheduleSummary,
  type TimeRange,
  type TimeRangeLock,
  type Weekday,
} from "@coldbox/shared";
import {
  ALL_WEEK,
  compileRanges,
  complement,
  hoursAt,
  isWithin,
  SEARCH_LIMIT_MS,
  type WeekHours,
} from "./schedule.ts";

const MINUTE = 60_000;

/**
 * A step toward turning an entry off that is kept in memory only, never in
 * the database, so a restart drops it.
 */
export type PendingTurnOff =
  /** A random text lock's challenge: the words the owner was last shown. */
  | { type: "challenge"; words: readonly string[] }
  /** A delay lock's running wait, which ends at `endsAt` on the monotonic clock. */
  | { type: "wait"; endsAt: number };

/** An entry's schedule and lock, whether it is on, and any step toward turning it off. */
export interface LockState {
  schedule: Schedule;
  lock: Lock;
  on: boolean;
  pending?: PendingTurnOff;
}

/** The state of a new entry until its schedule and lock are set. */
export const NO_LOCK: LockState = {
  schedule: { type: "always" },
  lock: { type: "none" },
  on: false,
};

/** The moment a decision is made at, and the time zone time ranges follow. */
export interface LockClock {
  /** Wall-clock milliseconds since the epoch. Time ranges and dates follow it. */
  now: number;
  /**
   * Milliseconds on a monotonic clock, which changing the system clock does
   * not move. Delay waits run on it.
   */
  monotonic: number;
  timeZone: string;
}

/** Same as the shared `EntryStatus`, with its times as epoch milliseconds. */
export interface LockEvaluation {
  on: boolean;
  blocked: boolean;
  locked: boolean;
  canTurnOff: boolean;
  blockChangesAt: number | undefined;
  lockChangesAt: number | undefined;
}

/**
 * The state with what time has done to it applied. A delay lock's finished
 * wait leaves the entry off. An until-date lock whose date has passed is
 * over: the entry is off and has no lock, whether it was on or off before.
 * Returns `state` itself when there is nothing to apply, so a caller can
 * tell whether the stored state needs saving.
 */
export function settleLock(state: LockState, { now, monotonic }: LockClock): LockState {
  const { schedule, lock, on, pending } = state;
  if (lock.type === "delay" && on && pending?.type === "wait" && monotonic >= pending.endsAt) {
    return { schedule, lock, on: false };
  }
  if (lock.type === "until" && now >= Date.parse(lock.until)) {
    return { schedule, lock: NO_LOCK.lock, on: false };
  }
  return state;
}

/**
 * Works out whether the entry is blocked and whether it is locked. Both need
 * the entry to be on. It is blocked while its schedule covers the time, and
 * locked while its lock's condition is not met. What time has done to the
 * entry counts at once, saved or not (`settleLock`).
 */
export function evaluateLock(state: LockState, clock: LockClock): LockEvaluation {
  const { schedule, lock, on, pending } = settleLock(state, clock);
  const { now, timeZone } = clock;

  let locked = on;
  let canTurnOff = on;
  let lockChangesAt: number | undefined;
  /** When the entry turns off by itself, if it is going to. */
  let turnsOffAt: number | undefined;
  switch (lock.type) {
    case "none":
      locked = false;
      break;
    case "timeRange":
      if (on) {
        const { inside, changesAt } = hoursAt(lockedHours(lock), now, timeZone);
        locked = inside;
        canTurnOff = !inside;
        lockChangesAt = changesAt;
      }
      break;
    case "until":
      // The entry turns off by itself when the date passes, so it is never
      // turned off by hand. The date is still ahead: a lock whose date has
      // passed is settled away above.
      canTurnOff = false;
      if (on) lockChangesAt = turnsOffAt = Date.parse(lock.until);
      break;
    case "randomText":
      // Typing a challenge's words turns the entry off, which can start at
      // any time.
      break;
    case "delay":
      // The wait's end is shown on the wall clock, but only the monotonic
      // clock decides when it comes.
      if (on && pending?.type === "wait") {
        canTurnOff = false;
        lockChangesAt = turnsOffAt = now + (pending.endsAt - clock.monotonic);
      }
      break;
  }

  let blocked = false;
  let blockChangesAt: number | undefined;
  if (on) {
    const { inside, changesAt } = hoursAt(blockedHours(schedule), now, timeZone);
    blocked = inside;
    // A block ends early if the entry turns off inside it, and one that
    // would start after the entry has turned off never does.
    if (changesAt === undefined) blockChangesAt = inside ? turnsOffAt : undefined;
    else if (turnsOffAt === undefined || changesAt < turnsOffAt) blockChangesAt = changesAt;
    else blockChangesAt = inside ? turnsOffAt : undefined;
  }

  return { on, blocked, locked, canTurnOff, blockChangesAt, lockChangesAt };
}

/** The hours of the week `schedule` blocks an entry that is on. */
function blockedHours(schedule: Schedule): WeekHours {
  return schedule.type === "always" ? ALL_WEEK : compileRanges(schedule.blocks);
}

/** How much of the week `schedule` blocks an entry that is on, as the activity log keeps it. */
export function summarizeSchedule(schedule: Schedule): ScheduleSummary {
  if (schedule.type === "always") return { type: "always" };
  const blocked = compileRanges(schedule.blocks).intervals.reduce(
    (total, [from, to]) => total + (to - from),
    0,
  );
  return { type: "weekly", minutes: blocked / MINUTE };
}

/** The hours of the week a time range lock keeps an entry that is on locked. */
function lockedHours(lock: TimeRangeLock): WeekHours {
  const range = compileRanges([lock]);
  return lock.mode === "lock" ? range : complement(range);
}

export type EntryAction =
  | { type: "reveal" }
  | { type: "editText" }
  | { type: "rename" }
  | { type: "delete" }
  /**
   * Turn the entry off, or start to: a delay lock starts its wait. A random
   * text lock needs `answer`, the current challenge's words as typed.
   */
  | { type: "turnOff"; answer?: string }
  /**
   * Turn the entry on. One that is already on stays on, and loses any
   * challenge or running wait.
   */
  | { type: "turnOn" }
  /**
   * Set a new lock or change the current one's settings. The entry stays on
   * or off as it was, and loses any challenge or running wait. An entry with
   * no lock gets another lock type only while it is off.
   */
  | { type: "setLock"; lock: Lock }
  /** Set when the entry is blocked. It stays on or off as it was. */
  | { type: "setSchedule"; schedule: Schedule }
  /**
   * Show a random text lock's owner new words to type, which replace any
   * shown before. The caller draws them, so this stays pure.
   */
  | { type: "startChallenge"; words: readonly string[] };

export type Decision =
  | { allowed: true; state: LockState }
  | {
      allowed: false;
      /**
       * 400: the new lock is invalid. 409: nothing to do it with, or the
       * entry must be off first. 423: the entry is blocked or locked.
       */
      status: 400 | 409 | 423;
      /** Why, in a sentence or two. Any time in it is on the 24-hour clock. */
      reason: string;
      /** The same with its times on the 12-hour clock, for a reader who asks for that. */
      reason12: string;
      /** When what refused a 423 next changes by itself: the block ends, or the entry unlocks. */
      changesAt?: number;
    };

/**
 * Applies the access rules to `action` on an entry in `current`. When the
 * action is allowed, the result carries the state after it.
 *
 * The text is out of reach while the entry is blocked. Turning the entry
 * off and loosening its lock or schedule are out of reach while it is
 * locked. Deleting it is allowed at any time, since it never shows the text.
 *
 * Adding an entry is always allowed: a new entry starts from NO_LOCK, which
 * is neither blocked nor locked, so it is decided as a setSchedule and a
 * setLock from there.
 */
export function decide(current: LockState, action: EntryAction, clock: LockClock): Decision {
  const state = settleLock(current, clock);
  const now = evaluateLock(state, clock);
  const allow = (next: LockState = state): Decision => ({ allowed: true, state: next });
  const blocked = (reason: string): Decision => ({
    allowed: false,
    status: 423,
    ...onEachClock((hour12) => `${reason} ${whatTheTextNeeds(state, now, clock, hour12)}`),
    ...(now.blockChangesAt !== undefined && { changesAt: now.blockChangesAt }),
  });
  // Without `needs`, the refusal says what the lock is waiting for.
  const locked = (reason: string, needs?: string): Decision => ({
    allowed: false,
    status: 423,
    ...onEachClock(
      (hour12) => `${reason} ${needs ?? whatTheLockNeeds(state, now, clock, hour12)}`,
    ),
    ...(now.lockChangesAt !== undefined && { changesAt: now.lockChangesAt }),
  });
  const conflict = (reason: string): Decision => ({
    allowed: false,
    status: 409,
    reason,
    reason12: reason,
  });
  const { schedule, lock, pending } = state;

  switch (action.type) {
    case "rename":
      // The name is never hidden, so renaming gets past nothing.
      return allow();

    case "reveal":
      return now.blocked ? blocked("This entry is blocked.") : allow();
    case "editText":
      return now.blocked
        ? blocked("The text can only be edited while the entry is not blocked.")
        : allow();
    case "delete":
      // The text goes with the entry, unseen, so neither a block nor a lock
      // stands in the way.
      return allow();

    case "turnOff": {
      if (!now.on) return allow();
      const off: LockState = { schedule, lock, on: false };
      switch (lock.type) {
        case "none":
          return allow(off);
        case "timeRange":
          return now.locked
            ? locked("The entry can only be turned off in its unlocked hours.")
            : allow(off);
        case "until":
          return locked("This entry turns off by itself when its date passes.");
        case "randomText":
          if (pending?.type !== "challenge") {
            return locked("There are no words to check the answer against.", "Ask for new words first.");
          }
          return matchesWords(action.answer, pending.words)
            ? allow(off)
            : locked("The words did not match.", "Each attempt needs new words.");
        case "delay":
          // Asking again while the wait runs changes nothing.
          if (pending?.type === "wait") return allow();
          return allow({
            schedule,
            lock,
            on: true,
            pending: { type: "wait", endsAt: clock.monotonic + lock.minutes * MINUTE },
          });
      }
    }

    case "turnOn":
      return allow({ schedule, lock, on: true });

    case "setLock": {
      const problem = problemWithNewLock(action.lock, clock);
      if (problem) return { allowed: false, status: 400, reason: problem, reason12: problem };
      // A new lock starts when the entry is turned on, which asks first. So an
      // entry with no lock that is on gets another lock type only once it is off.
      if (lock.type === "none" && action.lock.type !== "none" && now.on) {
        return conflict(
          "An entry with no lock can only be given one while it is off. Turn it off first.",
        );
      }
      const next: LockState = { schedule, lock: action.lock, on: now.on };
      if (!now.locked || isTighter(action.lock, lock)) return allow(next);
      return locked(loosenRefusal(lock, action.lock));
    }

    case "setSchedule":
      if (!now.locked || covers(action.schedule, schedule)) {
        return allow({ ...state, schedule: action.schedule });
      }
      return locked("While the entry is locked, blocked time can only be added, not removed.");

    case "startChallenge":
      if (lock.type !== "randomText") return conflict("Only a random text lock has words to type.");
      if (!now.on) return conflict("The entry is already off.");
      return allow({ schedule, lock, on: true, pending: { type: "challenge", words: action.words } });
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
  if (next.type === "timeRange" && current.type === "timeRange") {
    return isWithin(lockedHours(current), lockedHours(next));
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

/** Whether `next` blocks at every moment that `current` does. */
export function covers(next: Schedule, current: Schedule): boolean {
  return isWithin(blockedHours(current), blockedHours(next));
}

/**
 * Why `lock` cannot be set at `clock.now`, or undefined if it can. A lock
 * must leave the entry able to unlock later: a time range needs unlocked
 * hours, and a date must be in the future.
 */
function problemWithNewLock(lock: Lock, { now }: LockClock): string | undefined {
  switch (lock.type) {
    case "none":
    case "randomText":
    case "delay":
      return undefined;
    case "timeRange":
      return complement(lockedHours(lock)).intervals.length > 0
        ? undefined
        : "This time range has no unlocked hours, so the entry could never be turned off.";
    case "until":
      return Date.parse(lock.until) > now ? undefined : "The date must be in the future.";
  }
}

function loosenRefusal(current: Lock, next: Lock): string {
  if (next.type !== current.type) {
    return "The lock can only be removed or changed to another type while the entry is unlocked.";
  }
  switch (current.type) {
    case "timeRange":
      return "While the entry is locked, locked hours can only be added, not removed.";
    case "until":
      return "While the entry is locked, the date can only be moved later.";
    case "randomText":
      return "While the entry is locked, the number of words can only be raised.";
    case "delay":
      return "While the entry is locked, the wait can only be made longer.";
    case "none":
      // Never reached: an entry with no lock is never locked.
      return "The lock cannot be changed now.";
  }
}

/** A refusal's reason on the 24-hour clock and on the 12-hour one. */
function onEachClock(reason: (hour12: boolean) => string): { reason: string; reason12: string } {
  return { reason: reason(false), reason12: reason(true) };
}

/** What a blocked entry's text is waiting for, as a sentence. */
function whatTheTextNeeds(
  state: LockState,
  now: LockEvaluation,
  clock: LockClock,
  hour12: boolean,
): string {
  // A scheduled block ends by itself. Blocked at all times, the text waits
  // for the entry to be turned off, which is up to the lock.
  if (state.schedule.type === "weekly" && now.blockChangesAt !== undefined) {
    return `The block ends ${formatInstant(now.blockChangesAt, clock.timeZone, hour12)}.`;
  }
  if (!now.locked) return "It can be turned off now.";
  if (state.lock.type === "timeRange" && now.lockChangesAt !== undefined) {
    return `It can be turned off from ${formatInstant(now.lockChangesAt, clock.timeZone, hour12)}.`;
  }
  return whatTheLockNeeds(state, now, clock, hour12);
}

/** What a locked entry is waiting for, as a sentence. */
function whatTheLockNeeds(
  { lock }: LockState,
  now: LockEvaluation,
  { timeZone }: LockClock,
  hour12: boolean,
): string {
  const when =
    now.lockChangesAt === undefined
      ? undefined
      : formatInstant(now.lockChangesAt, timeZone, hour12);
  switch (lock.type) {
    case "none":
      return "";
    case "timeRange":
      return when === undefined
        ? `It does not unlock in the next ${SEARCH_LIMIT_MS / (7 * 24 * 60 * MINUTE)} weeks.`
        : `It unlocks ${when}.`;
    case "until":
      return `It unlocks ${when}.`;
    case "randomText":
      return `Typing ${lock.words} random ${lock.words === 1 ? "word" : "words"} turns it off.`;
    case "delay":
      return when === undefined
        ? `Asking to turn it off starts a wait of ${formatMinutes(lock.minutes)}.`
        : `The wait ends ${when}.`;
  }
}

const instantFormats = new Map<string, Intl.DateTimeFormat>();

/** For example "Tue, Dec 1, 2026, 22:00 EST", or with `hour12` "Tue, Dec 1, 2026, 10:00 PM EST". */
export function formatInstant(t: number, timeZone: string, hour12 = false): string {
  const key = `${timeZone} ${hour12}`;
  let format = instantFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: hour12 ? "numeric" : "2-digit",
      minute: "2-digit",
      hourCycle: hour12 ? "h12" : "h23",
      timeZoneName: "short",
    });
    instantFormats.set(key, format);
  }
  return format.format(t);
}

/** Thrown for a lock or schedule that is malformed; the message says what is wrong. */
export class InvalidLockError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "InvalidLockError";
  }
}

const LOCK_TYPES: readonly LockType[] = ["none", "timeRange", "until", "randomText", "delay"];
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
    case "timeRange": {
      allowOnly(input, ["type", "mode", "days", "start", "end"]);
      const { mode } = input;
      if (mode !== "lock" && mode !== "unlock") {
        throw new InvalidLockError('A time range lock needs a mode: "lock" or "unlock".');
      }
      return { type: "timeRange", mode, ...parseRange(input, "The time range") };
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

/**
 * Checks that `input` is a well-formed schedule and returns it in its stored
 * form, each block's days sorted without repeats. Throws InvalidLockError
 * otherwise.
 */
export function parseSchedule(input: unknown): Schedule {
  if (!isRecord(input) || typeof input.type !== "string") {
    throw new InvalidLockError('A schedule needs a type: "always" or "weekly".');
  }
  switch (input.type) {
    case "always":
      allowOnly(input, ["type"], "The schedule");
      return { type: "always" };
    case "weekly": {
      allowOnly(input, ["type", "blocks"], "The schedule");
      const { blocks } = input;
      if (!Array.isArray(blocks)) {
        throw new InvalidLockError("A weekly schedule needs a list of blocks.");
      }
      if (blocks.length > SCHEDULE_MAX_BLOCKS) {
        throw new InvalidLockError(`A schedule can have at most ${SCHEDULE_MAX_BLOCKS} blocks.`);
      }
      return { type: "weekly", blocks: blocks.map(parseBlock) };
    }
    default:
      throw new InvalidLockError('The schedule type must be "always" or "weekly".');
  }
}

function parseBlock(input: unknown, index: number): TimeRange {
  const which = `Block ${index + 1}`;
  if (!isRecord(input)) throw new InvalidLockError(`${which} must be an object.`);
  allowOnly(input, ["days", "start", "end"], which);
  return parseRange(input, which);
}

/** The days and times of `input`, which `which` names in any complaint. */
function parseRange(input: Record<string, unknown>, which: string): TimeRange {
  const { days, start, end } = input;
  if (
    !Array.isArray(days) ||
    days.length === 0 ||
    !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
  ) {
    throw new InvalidLockError(`${which} needs at least one day, each from 0 (Sunday) to 6 (Saturday).`);
  }
  for (const [label, time] of [["a start", start], ["an end", end]] as const) {
    if (typeof time !== "string" || !CLOCK_TIME.test(time)) {
      throw new InvalidLockError(`${which} needs ${label} time as HH:MM, from 00:00 to 23:59.`);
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
