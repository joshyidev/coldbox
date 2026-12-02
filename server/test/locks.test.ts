import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lock, ScheduleWindow, Weekday } from "@coldbox/shared";
import {
  decide,
  evaluateLock,
  InvalidLockError,
  NO_LOCK,
  parseLock,
  type Decision,
  type EntryAction,
  type LockClock,
  type LockState,
} from "../src/locks.ts";

const NY = "America/New_York";
const TUE: Weekday = 2;

/** The fake clock: Tuesday 2026-12-01 at noon in New York. */
const NOON: LockClock = { now: Date.parse("2026-12-01T12:00-05:00"), timeZone: NY };
const at = (iso: string): LockClock => ({ now: Date.parse(iso), timeZone: NY });

const schedule = (...windows: [string, string][]): Lock => ({
  type: "schedule",
  windows: windows.map(([start, end]): ScheduleWindow => ({ days: [TUE], start, end })),
});
const until = (iso: string): Lock => ({ type: "until", until: new Date(iso).toISOString() });

/** One entry in each state the access table distinguishes, at NOON. */
const STATES = {
  none: NO_LOCK,
  scheduleLocked: { lock: schedule(["20:00", "22:00"]), on: true },
  scheduleInWindow: { lock: schedule(["11:00", "13:00"]), on: true },
  scheduleOff: { lock: schedule(["20:00", "22:00"]), on: false },
  untilLocked: { lock: until("2026-12-10T09:00-05:00"), on: true },
  untilPassed: { lock: until("2026-11-30T09:00-05:00"), on: true },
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
};

/** A tighter lock of the same type: a shorter window, or a later date. */
const TIGHTER: Record<StateName, Lock | undefined> = {
  none: undefined,
  scheduleLocked: schedule(["20:30", "21:00"]),
  scheduleInWindow: schedule(["11:00", "12:30"]),
  scheduleOff: schedule(["20:30", "21:00"]),
  untilLocked: until("2026-12-20T09:00-05:00"),
  untilPassed: until("2026-12-20T09:00-05:00"),
};

/** A looser lock of the same type: an extra window, or an earlier (still future) date. */
const LOOSER: Record<StateName, Lock | undefined> = {
  none: undefined,
  scheduleLocked: schedule(["20:00", "22:00"], ["12:30", "13:00"]),
  scheduleInWindow: schedule(["11:00", "13:00"], ["15:00", "16:00"]),
  scheduleOff: schedule(["20:00", "22:00"], ["12:30", "13:00"]),
  untilLocked: until("2026-12-05T09:00-05:00"),
  untilPassed: undefined,
};

/** A lock of another type. */
const OTHER_TYPE: Record<StateName, Lock> = {
  none: schedule(["20:00", "22:00"]),
  scheduleLocked: until("2026-12-10T09:00-05:00"),
  scheduleInWindow: until("2026-12-10T09:00-05:00"),
  scheduleOff: until("2026-12-10T09:00-05:00"),
  untilLocked: schedule(["20:00", "22:00"]),
  untilPassed: schedule(["20:00", "22:00"]),
};

const yes = true;
const no = false;
/** Expected outcomes in STATE_NAMES order; undefined where a row does not apply. */
type Row = [boolean | undefined, boolean | undefined, boolean, boolean, boolean, boolean | undefined];

/**
 * The access table from the design doc, one row per action. Columns:
 * none, schedule locked, schedule inside a window, schedule off,
 * until-date not yet passed, until-date passed.
 */
const ACCESS_TABLE: [action: string, make: (s: StateName) => EntryAction | undefined, Row][] = [
  ["Reveal an entry's text", () => ({ type: "reveal" }), [yes, no, yes, yes, no, yes]],
  ["Edit an entry's text", () => ({ type: "editText" }), [yes, no, yes, yes, no, yes]],
  ["Rename an entry", () => ({ type: "rename" }), [yes, yes, yes, yes, yes, yes]],
  // Already off counts as done: none, scheduleOff and untilPassed.
  ["Turn a lock off", () => ({ type: "turnOff" }), [yes, no, yes, yes, no, yes]],
  // No lock has nothing to turn on; a passed date needs a new date instead.
  ["Turn a lock back on", () => ({ type: "turnOn" }), [no, yes, yes, yes, yes, no]],
  [
    "Tighten a lock without changing its type",
    (s) => TIGHTER[s] && { type: "setLock", lock: TIGHTER[s] },
    [undefined, yes, yes, yes, yes, yes],
  ],
  [
    "Loosen a lock",
    (s) => LOOSER[s] && { type: "setLock", lock: LOOSER[s] },
    [undefined, no, yes, yes, no, undefined],
  ],
  [
    "Change a lock's type",
    (s) => ({ type: "setLock", lock: OTHER_TYPE[s] }),
    [yes, no, yes, yes, no, yes],
  ],
  [
    "Remove a lock",
    () => ({ type: "setLock", lock: { type: "none" } }),
    [yes, no, yes, yes, no, yes],
  ],
  ["Delete an entry", () => ({ type: "delete" }), [yes, no, yes, yes, no, yes]],
];

test("the fake clock's states are locked and unlocked as expected", () => {
  for (const name of STATE_NAMES) {
    assert.equal(evaluateLock(STATES[name], NOON).unlocked, UNLOCKED[name], name);
  }
});

for (const [label, make, expected] of ACCESS_TABLE) {
  test(`access table: ${label}`, () => {
    for (const [column, name] of STATE_NAMES.entries()) {
      const action = make(name);
      if (expected[column] === undefined || action === undefined) continue;
      const decision = decide(STATES[name], action, NOON);
      assert.equal(decision.allowed, expected[column], `${label} with ${name}: ${reasonOf(decision)}`);
      // Refusals for a locked entry say when it unlocks.
      if (!decision.allowed && !UNLOCKED[name]) {
        assert.equal(decision.status, 423, `${label} with ${name}`);
        assert.equal(typeof decision.unlocksAt, "number", `${label} with ${name}`);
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
  assert.deepEqual(evaluateLock(state, { now: date, timeZone: NY }), {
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
});

test("rejects malformed locks with a message that says what is wrong", () => {
  const window = { days: [1], start: "09:00", end: "17:00" };
  const cases: [unknown, RegExp][] = [
    [null, /needs a type/],
    [{ type: "forever" }, /must be "none", "schedule" or "until"/],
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
