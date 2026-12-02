import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lock, ScheduleWindow, Weekday } from "@coldbox/shared";
import {
  decide,
  evaluateLock,
  InvalidLockError,
  NO_LOCK,
  parseLock,
  settleLock,
  type Decision,
  type EntryAction,
  type LockClock,
  type LockState,
} from "../src/locks.ts";

const NY = "America/New_York";
const TUE: Weekday = 2;
const MINUTE = 60_000;

/**
 * The fake clock: Tuesday 2026-12-01 at noon in New York, with an arbitrary
 * reading of the monotonic clock.
 */
const NOON: LockClock = {
  now: Date.parse("2026-12-01T12:00-05:00"),
  monotonic: 5_000_000,
  timeZone: NY,
};
/** The system clock at `iso`, and the monotonic clock `elapsed` ms after NOON's. */
const at = (iso: string, elapsed = 0): LockClock => ({
  now: Date.parse(iso),
  monotonic: NOON.monotonic + elapsed,
  timeZone: NY,
});

const schedule = (...windows: [string, string][]): Lock => ({
  type: "schedule",
  windows: windows.map(([start, end]): ScheduleWindow => ({ days: [TUE], start, end })),
});
const until = (iso: string): Lock => ({ type: "until", until: new Date(iso).toISOString() });
const randomText = (words: number): Lock => ({ type: "randomText", words });
const delay = (minutes: number): Lock => ({ type: "delay", minutes });

/** The words a random text lock was last shown, in the states below. */
const CHALLENGE = ["acid", "acorn", "acre", "acts", "afar", "affix", "aged", "agent"];

/** One entry in each state the access table distinguishes, at NOON. */
const STATES = {
  none: NO_LOCK,
  scheduleLocked: { lock: schedule(["20:00", "22:00"]), on: true },
  scheduleInWindow: { lock: schedule(["11:00", "13:00"]), on: true },
  scheduleOff: { lock: schedule(["20:00", "22:00"]), on: false },
  untilLocked: { lock: until("2026-12-10T09:00-05:00"), on: true },
  untilPassed: { lock: until("2026-11-30T09:00-05:00"), on: true },
  randomOn: { lock: randomText(8), on: true },
  randomChallenged: {
    lock: randomText(8),
    on: true,
    pending: { type: "challenge", words: CHALLENGE },
  },
  randomOff: { lock: randomText(8), on: false },
  delayOn: { lock: delay(60), on: true },
  delayWaiting: {
    lock: delay(60),
    on: true,
    pending: { type: "wait", endsAt: NOON.monotonic + 30 * MINUTE },
  },
  delayWaitEnded: { lock: delay(60), on: true, pending: { type: "wait", endsAt: NOON.monotonic } },
  delayOff: { lock: delay(60), on: false },
} satisfies Record<string, LockState>;
type StateName = keyof typeof STATES;
const STATE_NAMES = Object.keys(STATES) as StateName[];

const UNLOCKED: Record<StateName, boolean> = {
  none: true,
  scheduleLocked: false,
  scheduleInWindow: true,
  scheduleOff: true,
  untilLocked: false,
  untilPassed: true,
  randomOn: false,
  randomChallenged: false,
  randomOff: true,
  delayOn: false,
  delayWaiting: false,
  delayWaitEnded: true,
  delayOff: true,
};

/** A tighter lock of the same type: a shorter window, a later date, more words, a longer wait. */
const TIGHTER: Record<StateName, Lock | undefined> = {
  none: undefined,
  scheduleLocked: schedule(["20:30", "21:00"]),
  scheduleInWindow: schedule(["11:00", "12:30"]),
  scheduleOff: schedule(["20:30", "21:00"]),
  untilLocked: until("2026-12-20T09:00-05:00"),
  untilPassed: until("2026-12-20T09:00-05:00"),
  randomOn: randomText(10),
  randomChallenged: randomText(10),
  randomOff: randomText(10),
  delayOn: delay(90),
  delayWaiting: delay(90),
  delayWaitEnded: delay(90),
  delayOff: delay(90),
};

/**
 * A looser lock of the same type: an extra window, an earlier (still future)
 * date, fewer words, a shorter wait.
 */
const LOOSER: Record<StateName, Lock | undefined> = {
  none: undefined,
  scheduleLocked: schedule(["20:00", "22:00"], ["12:30", "13:00"]),
  scheduleInWindow: schedule(["11:00", "13:00"], ["15:00", "16:00"]),
  scheduleOff: schedule(["20:00", "22:00"], ["12:30", "13:00"]),
  untilLocked: until("2026-12-05T09:00-05:00"),
  untilPassed: undefined,
  randomOn: randomText(4),
  randomChallenged: randomText(4),
  randomOff: randomText(4),
  delayOn: delay(30),
  delayWaiting: delay(30),
  delayWaitEnded: delay(30),
  delayOff: delay(30),
};

/** A lock of another type. */
const OTHER_TYPE: Record<StateName, Lock> = {
  none: schedule(["20:00", "22:00"]),
  scheduleLocked: until("2026-12-10T09:00-05:00"),
  scheduleInWindow: until("2026-12-10T09:00-05:00"),
  scheduleOff: until("2026-12-10T09:00-05:00"),
  untilLocked: schedule(["20:00", "22:00"]),
  untilPassed: schedule(["20:00", "22:00"]),
  randomOn: delay(60),
  randomChallenged: delay(60),
  randomOff: delay(60),
  delayOn: randomText(8),
  delayWaiting: randomText(8),
  delayWaitEnded: randomText(8),
  delayOff: randomText(8),
};

const always = () => true;
const whileUnlocked = (s: StateName) => UNLOCKED[s];

/** One row of the access table from the design doc. */
interface AccessRow {
  action: string;
  /** The action on an entry in state `s`; undefined where the row does not apply. */
  make: (s: StateName) => EntryAction | undefined;
  /** Whether the action should go through for an entry in state `s`. */
  expected: (s: StateName) => boolean;
  /** Whether it went through; by default, whether it was allowed. */
  outcome?: (decision: Decision) => boolean;
}

const ACCESS_TABLE: AccessRow[] = [
  { action: "Reveal an entry's text", make: () => ({ type: "reveal" }), expected: whileUnlocked },
  { action: "Edit an entry's text", make: () => ({ type: "editText" }), expected: whileUnlocked },
  { action: "Rename an entry", make: () => ({ type: "rename" }), expected: always },
  {
    action: "Turn a lock off",
    // With the right words wherever a challenge is showing.
    make: (s) => {
      const { pending } = STATES[s] as LockState;
      return { type: "turnOff", answer: pending?.type === "challenge" ? pending.words.join(" ") : undefined };
    },
    // Already off counts as done. A random text lock turns off once its
    // challenge is answered; asking a delay lock to turn off only starts its
    // wait, so the lock is still on afterwards.
    expected: (s) => UNLOCKED[s] || s === "randomChallenged",
    outcome: (d) => d.allowed && !evaluateLock(d.state, NOON).on,
  },
  {
    action: "Turn a lock back on",
    make: () => ({ type: "turnOn" }),
    // No lock has nothing to turn on; a passed date needs a new date instead.
    expected: (s) => s !== "none" && s !== "untilPassed",
  },
  {
    action: "Tighten a lock without changing its type",
    make: (s) => TIGHTER[s] && { type: "setLock", lock: TIGHTER[s] },
    expected: always,
  },
  {
    action: "Loosen a lock",
    make: (s) => LOOSER[s] && { type: "setLock", lock: LOOSER[s] },
    expected: whileUnlocked,
  },
  {
    action: "Change a lock's type",
    make: (s) => ({ type: "setLock", lock: OTHER_TYPE[s] }),
    expected: whileUnlocked,
  },
  {
    action: "Remove a lock",
    make: () => ({ type: "setLock", lock: { type: "none" } }),
    expected: whileUnlocked,
  },
  { action: "Delete an entry", make: () => ({ type: "delete" }), expected: whileUnlocked },
];

test("the fake clock's states are locked and unlocked as expected", () => {
  for (const name of STATE_NAMES) {
    assert.equal(evaluateLock(STATES[name], NOON).unlocked, UNLOCKED[name], name);
  }
});

for (const { action: label, make, expected, outcome = (d: Decision) => d.allowed } of ACCESS_TABLE) {
  test(`access table: ${label}`, () => {
    for (const name of STATE_NAMES) {
      const action = make(name);
      if (action === undefined) continue;
      const decision = decide(STATES[name], action, NOON);
      assert.equal(outcome(decision), expected(name), `${label} with ${name}: ${reasonOf(decision)}`);
      // Refusals for a locked entry say when it next unlocks by itself, if
      // it ever does.
      if (!decision.allowed && !UNLOCKED[name]) {
        assert.equal(decision.status, 423, `${label} with ${name}`);
        assert.equal(decision.unlocksAt, evaluateLock(STATES[name], NOON).changesAt, `${label} with ${name}`);
      }
    }
  });
}

test("access table: Add an entry, at any time and with any lock", () => {
  const locks: Lock[] = [{ type: "none" }, ...STATE_NAMES.map((s) => OTHER_TYPE[s])];
  for (const lock of locks) {
    for (const clock of [NOON, at("2026-12-01T21:00-05:00"), at("2026-12-09T09:00-05:00")]) {
      const decision = decide(NO_LOCK, { type: "setLock", lock }, clock);
      assert.deepEqual(decision, {
        allowed: true,
        state: { lock, on: lock.type !== "none" },
      });
    }
  }
});

test("a reveal refused while locked says what the lock still needs", () => {
  assert.deepEqual(decide(STATES.scheduleLocked, { type: "reveal" }, NOON), {
    allowed: false,
    status: 423,
    reason: "This entry is locked. The next window opens Tue, Dec 1, 2026, 20:00 EST.",
    unlocksAt: Date.parse("2026-12-01T20:00-05:00"),
  });
  assert.deepEqual(decide(STATES.untilLocked, { type: "reveal" }, NOON), {
    allowed: false,
    status: 423,
    reason: "This entry is locked. It unlocks Thu, Dec 10, 2026, 09:00 EST.",
    unlocksAt: Date.parse("2026-12-10T09:00-05:00"),
  });
  assert.deepEqual(decide(STATES.randomOn, { type: "reveal" }, NOON), {
    allowed: false,
    status: 423,
    reason: "This entry is locked. Typing 8 random words turns the lock off.",
  });
  assert.deepEqual(decide(STATES.delayOn, { type: "reveal" }, NOON), {
    allowed: false,
    status: 423,
    reason: "This entry is locked. Asking to turn the lock off starts a wait of 1 hour.",
  });
  assert.deepEqual(decide(STATES.delayWaiting, { type: "reveal" }, NOON), {
    allowed: false,
    status: 423,
    reason: "This entry is locked. The wait ends Tue, Dec 1, 2026, 12:30 EST.",
    unlocksAt: Date.parse("2026-12-01T12:30-05:00"),
  });
});

test("a schedule lock opens in its window and closes again after it", () => {
  const state = STATES.scheduleInWindow;
  assert.deepEqual(evaluateLock(state, NOON), {
    on: true,
    unlocked: true,
    canTurnOff: true,
    canTurnOn: false,
    changesAt: Date.parse("2026-12-01T13:00-05:00"),
  });
  assert.equal(decide(state, { type: "reveal" }, NOON).allowed, true);

  const after = at("2026-12-01T13:00-05:00");
  assert.deepEqual(evaluateLock(state, after), {
    on: true,
    unlocked: false,
    canTurnOff: false,
    canTurnOn: false,
    changesAt: Date.parse("2026-12-08T11:00-05:00"),
  });
  assert.equal(decide(state, { type: "reveal" }, after).allowed, false);
});

test("a schedule lock turned off in its window stays off after the window closes", () => {
  const off = allowedState(decide(STATES.scheduleInWindow, { type: "turnOff" }, NOON));
  assert.equal(off.on, false);
  const later = at("2026-12-03T12:00-05:00");
  assert.deepEqual(evaluateLock(off, later), {
    on: false,
    unlocked: true,
    canTurnOff: false,
    canTurnOn: true,
    changesAt: undefined,
  });

  // Turning it back on locks it at once, outside a window.
  const on = allowedState(decide(off, { type: "turnOn" }, later));
  assert.deepEqual(on, STATES.scheduleInWindow);
  assert.equal(evaluateLock(on, later).unlocked, false);
});

test("an until-date lock turns off by itself when the date passes", () => {
  const state = STATES.untilLocked;
  const date = Date.parse("2026-12-10T09:00-05:00");
  assert.deepEqual(evaluateLock(state, at("2026-12-10T08:59:59.999-05:00")), {
    on: true,
    unlocked: false,
    canTurnOff: false,
    canTurnOn: false,
    changesAt: date,
  });
  assert.deepEqual(evaluateLock(state, { ...NOON, now: date }), {
    on: false,
    unlocked: true,
    canTurnOff: false,
    canTurnOn: false,
    changesAt: undefined,
  });

  // Turning it back on needs a new future date.
  const later = at("2026-12-11T09:00-05:00");
  const turnOn = decide(state, { type: "turnOn" }, later);
  assert.equal(turnOn.allowed, false);
  assert.match(reasonOf(turnOn), /Set a new date in the future/);
  const relocked = decide(state, { type: "setLock", lock: until("2026-12-24T09:00-05:00") }, later);
  assert.equal(relocked.allowed && evaluateLock(relocked.state, later).unlocked, false);
});

test("a random text lock turns off only with the words of its current challenge", () => {
  const started = decide(STATES.randomOn, { type: "startChallenge", words: CHALLENGE }, NOON);
  assert.deepEqual(allowedState(started), STATES.randomChallenged);
  // Only a random text lock that is on has words to type.
  for (const state of [STATES.randomOff, STATES.scheduleLocked, NO_LOCK]) {
    const refused = decide(state, { type: "startChallenge", words: CHALLENGE }, NOON);
    assert.equal(!refused.allowed && refused.status, 409);
  }

  const wrongAnswers = [
    undefined,
    "",
    CHALLENGE.slice(0, -1).join(" "),
    [...CHALLENGE, "acid"].join(" "),
    CHALLENGE.toReversed().join(" "),
    CHALLENGE.join(" ").toUpperCase(),
    CHALLENGE.join(""),
  ];
  for (const answer of wrongAnswers) {
    const decision = decide(STATES.randomChallenged, { type: "turnOff", answer }, NOON);
    assert.equal(decision.allowed, false, String(answer));
    assert.equal(reasonOf(decision), "The words did not match. Each attempt needs new words.");
  }
  // Without a challenge, even the right words are refused.
  const unasked = decide(STATES.randomOn, { type: "turnOff", answer: CHALLENGE.join(" ") }, NOON);
  assert.match(reasonOf(unasked), /Ask for new words first/);

  // Spaces between and around the words do not count.
  const answer = `  ${CHALLENGE.join("   ")}\n`;
  const off = decide(STATES.randomChallenged, { type: "turnOff", answer }, NOON);
  assert.deepEqual(allowedState(off), { lock: randomText(8), on: false });

  // Turning the lock on, or setting it again, drops the challenge.
  assert.deepEqual(allowedState(decide(STATES.randomChallenged, { type: "turnOn" }, NOON)), STATES.randomOn);
  const tighter = decide(STATES.randomChallenged, { type: "setLock", lock: randomText(10) }, NOON);
  assert.deepEqual(allowedState(tighter), { lock: randomText(10), on: true });
});

test("a delay lock's wait runs on the monotonic clock, so changing the system clock does not shorten it", () => {
  const waiting = allowedState(decide(STATES.delayOn, { type: "turnOff" }, NOON));
  assert.deepEqual(waiting, {
    lock: delay(60),
    on: true,
    pending: { type: "wait", endsAt: NOON.monotonic + 60 * MINUTE },
  });
  assert.deepEqual(evaluateLock(waiting, NOON), {
    on: true,
    unlocked: false,
    canTurnOff: false,
    canTurnOn: false,
    changesAt: NOON.now + 60 * MINUTE,
  });

  // Asking again does not restart the wait.
  const askedAgain = decide(waiting, { type: "turnOff" }, at("2026-12-01T12:10-05:00", 10 * MINUTE));
  assert.deepEqual(allowedState(askedAgain), waiting);

  // A week later on the system clock, but 59 minutes on the monotonic clock:
  // still locked. Only the end shown moves with the system clock.
  const clockForward = at("2026-12-08T12:00-05:00", 59 * MINUTE);
  assert.equal(evaluateLock(waiting, clockForward).unlocked, false);
  assert.equal(evaluateLock(waiting, clockForward).changesAt, clockForward.now + MINUTE);
  assert.equal(decide(waiting, { type: "reveal" }, clockForward).allowed, false);
  assert.equal(settleLock(waiting, clockForward), waiting);

  // An hour on the monotonic clock, even with the system clock set back:
  // the lock is off.
  const clockBack = at("2026-11-01T12:00-05:00", 60 * MINUTE);
  assert.deepEqual(evaluateLock(waiting, clockBack), {
    on: false,
    unlocked: true,
    canTurnOff: false,
    canTurnOn: true,
    changesAt: undefined,
  });
  assert.equal(decide(waiting, { type: "reveal" }, clockBack).allowed, true);
  assert.deepEqual(settleLock(waiting, clockBack), { lock: delay(60), on: false });
});

test("turning a delay lock on, or setting it again, cancels its wait", () => {
  assert.deepEqual(allowedState(decide(STATES.delayWaiting, { type: "turnOn" }, NOON)), STATES.delayOn);
  const longer = decide(STATES.delayWaiting, { type: "setLock", lock: delay(90) }, NOON);
  assert.deepEqual(allowedState(longer), { lock: delay(90), on: true });

  // Turned back on after its wait has ended, it needs a new wait.
  const relocked = allowedState(decide(STATES.delayWaitEnded, { type: "turnOn" }, NOON));
  assert.deepEqual(relocked, STATES.delayOn);
  assert.equal(evaluateLock(relocked, NOON).unlocked, false);
});

test("setting or changing a lock turns it on", () => {
  const same = decide(STATES.scheduleOff, { type: "setLock", lock: STATES.scheduleOff.lock }, NOON);
  assert.deepEqual(same, { allowed: true, state: { lock: STATES.scheduleOff.lock, on: true } });
  const changed = decide(STATES.scheduleOff, { type: "setLock", lock: OTHER_TYPE.scheduleOff }, NOON);
  assert.deepEqual(changed, { allowed: true, state: { lock: OTHER_TYPE.scheduleOff, on: true } });
  // Removing the lock leaves it off.
  const removed = decide(STATES.scheduleOff, { type: "setLock", lock: { type: "none" } }, NOON);
  assert.deepEqual(removed, { allowed: true, state: NO_LOCK });
});

test("refuses a schedule with no future window, on creation and when tightening", () => {
  const noWindows: Lock = { type: "schedule", windows: [] };
  const noDays: Lock = { type: "schedule", windows: [{ days: [], start: "09:00", end: "17:00" }] };
  for (const lock of [noWindows, noDays]) {
    for (const state of [NO_LOCK, STATES.scheduleLocked]) {
      const decision = decide(state, { type: "setLock", lock }, NOON);
      assert.equal(decision.allowed, false);
      assert.equal(!decision.allowed && decision.status, 400);
      assert.match(reasonOf(decision), /no window coming up/);
    }
  }
});

test("refuses an until date that is not in the future", () => {
  for (const iso of ["2026-12-01T12:00-05:00", "2026-11-01T12:00-05:00"]) {
    const decision = decide(NO_LOCK, { type: "setLock", lock: until(iso) }, NOON);
    assert.equal(decision.allowed, false, iso);
    assert.match(reasonOf(decision), /must be in the future/);
  }
});

test("explains why a lock cannot be loosened while locked", () => {
  const cases: [StateName, Lock, RegExp][] = [
    ["scheduleLocked", LOOSER.scheduleLocked!, /windows can only be removed or shortened/],
    ["untilLocked", LOOSER.untilLocked!, /the date can only be moved later/],
    ["untilLocked", { type: "none" }, /only be removed or changed to another type while/],
    ["randomOn", LOOSER.randomOn!, /the number of words can only be raised/],
    ["delayWaiting", LOOSER.delayWaiting!, /the wait can only be made longer/],
    ["delayOn", OTHER_TYPE.delayOn, /only be removed or changed to another type while/],
  ];
  for (const [name, lock, reason] of cases) {
    assert.match(reasonOf(decide(STATES[name], { type: "setLock", lock }, NOON)), reason);
  }
});

test("parses locks into their stored form", () => {
  assert.deepEqual(parseLock({ type: "none" }), { type: "none" });
  assert.deepEqual(
    parseLock({ type: "schedule", windows: [{ days: [5, 1, 5, 0], start: "22:00", end: "02:00" }] }),
    { type: "schedule", windows: [{ days: [0, 1, 5], start: "22:00", end: "02:00" }] },
  );
  assert.deepEqual(parseLock({ type: "until", until: "2026-12-10T09:00-05:00" }), {
    type: "until",
    until: "2026-12-10T14:00:00.000Z",
  });
  assert.deepEqual(parseLock({ type: "randomText", words: 100 }), { type: "randomText", words: 100 });
  assert.deepEqual(parseLock({ type: "delay", minutes: 43_200 }), { type: "delay", minutes: 43_200 });
});

test("rejects malformed locks with a message that says what is wrong", () => {
  const window = { days: [1], start: "09:00", end: "17:00" };
  const cases: [unknown, RegExp][] = [
    [null, /needs a type/],
    [{ type: "forever" }, /must be "none", "schedule", "until", "randomText" or "delay"/],
    [{ type: "none", windows: [] }, /unknown field "windows"/],
    [{ type: "schedule" }, /at least one window/],
    [{ type: "schedule", windows: [] }, /at least one window/],
    [{ type: "schedule", windows: Array(51).fill(window) }, /at most 50 windows/],
    [{ type: "schedule", windows: [{ ...window, days: [] }] }, /Window 1 needs at least one day/],
    [{ type: "schedule", windows: [window, { ...window, days: [7] }] }, /Window 2 needs at least one day/],
    [{ type: "schedule", windows: [{ ...window, days: [1.5] }] }, /needs at least one day/],
    [{ type: "schedule", windows: [{ ...window, start: "24:00" }] }, /start time as HH:MM/],
    [{ type: "schedule", windows: [{ ...window, end: "9:00" }] }, /end time as HH:MM/],
    [{ type: "schedule", windows: [{ ...window, extra: 1 }] }, /Window 1 has an unknown field/],
    [{ type: "until" }, /ISO 8601 time with a UTC offset/],
    [{ type: "until", until: "2026-12-10T09:00" }, /ISO 8601 time with a UTC offset/],
    [{ type: "until", until: "tomorrow" }, /ISO 8601 time with a UTC offset/],
    [{ type: "until", until: 1_800_000_000_000 }, /ISO 8601 time with a UTC offset/],
    [{ type: "randomText" }, /whole number of words from 1 to 100/],
    [{ type: "randomText", words: 0 }, /whole number of words from 1 to 100/],
    [{ type: "randomText", words: 101 }, /whole number of words from 1 to 100/],
    [{ type: "randomText", words: 2.5 }, /whole number of words from 1 to 100/],
    [{ type: "randomText", words: "8" }, /whole number of words from 1 to 100/],
    [{ type: "randomText", words: 8, minutes: 5 }, /unknown field "minutes"/],
    [{ type: "delay" }, /whole number of minutes, from 1 to 43200 \(30 days\)/],
    [{ type: "delay", minutes: 0 }, /whole number of minutes/],
    [{ type: "delay", minutes: 43_201 }, /whole number of minutes/],
    [{ type: "delay", minutes: 1.5 }, /whole number of minutes/],
  ];
  for (const [input, message] of cases) {
    assert.throws(
      () => parseLock(input),
      (err) => err instanceof InvalidLockError && message.test(err.message),
      JSON.stringify(input),
    );
  }
});

function reasonOf(decision: Decision): string {
  return decision.allowed ? "allowed" : decision.reason;
}

function allowedState(decision: Decision): LockState {
  assert.equal(decision.allowed, true, reasonOf(decision));
  return (decision as Extract<Decision, { allowed: true }>).state;
}
