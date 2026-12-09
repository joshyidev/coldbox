import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lock, Schedule, TimeRange, Weekday } from "@coldbox/shared";
import {
  covers,
  decide,
  evaluateLock,
  InvalidLockError,
  isTighter,
  NO_LOCK,
  parseLock,
  parseSchedule,
  settleLock,
  type Decision,
  type EntryAction,
  type LockClock,
  type LockState,
} from "../src/locks.ts";

const NY = "America/New_York";
const TUE: Weekday = 2;
const EVERY_DAY: Weekday[] = [0, 1, 2, 3, 4, 5, 6];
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

const ALWAYS: Schedule = { type: "always" };
const NONE: Lock = { type: "none" };
/** Blocked on Tuesdays between each pair of times. */
const blocks = (...times: [string, string][]): Schedule => ({
  type: "weekly",
  blocks: times.map(([start, end]): TimeRange => ({ days: [TUE], start, end })),
});
/** Locked except on Tuesdays from `start` to `end`. */
const unlockIn = (start: string, end: string): Lock => ({
  type: "timeRange",
  mode: "unlock",
  days: [TUE],
  start,
  end,
});
/** Locked on Tuesdays from `start` to `end`. */
const lockIn = (start: string, end: string): Lock => ({
  type: "timeRange",
  mode: "lock",
  days: [TUE],
  start,
  end,
});
const until = (iso: string): Lock => ({ type: "until", until: new Date(iso).toISOString() });
const randomText = (words: number): Lock => ({ type: "randomText", words });
const delay = (minutes: number): Lock => ({ type: "delay", minutes });

/** The words a random text lock was last shown, in the states below. */
const CHALLENGE = ["acid", "acorn", "acre", "acts", "afar", "affix", "aged", "agent"];

/**
 * One entry in each state the access table distinguishes, at NOON. Those
 * from `untilLocked` on are blocked at all times while they are on.
 */
const STATES = {
  none: NO_LOCK,
  noneOn: { schedule: ALWAYS, lock: NONE, on: true },
  weeklyBlocked: { schedule: blocks(["09:00", "17:00"]), lock: NONE, on: true },
  weeklyOpen: { schedule: blocks(["20:00", "22:00"]), lock: NONE, on: true },
  rangeLocked: { schedule: ALWAYS, lock: unlockIn("20:00", "22:00"), on: true },
  rangeUnlocked: { schedule: ALWAYS, lock: unlockIn("11:00", "13:00"), on: true },
  rangeLockMode: { schedule: ALWAYS, lock: lockIn("09:00", "17:00"), on: true },
  rangeOff: { schedule: ALWAYS, lock: unlockIn("20:00", "22:00"), on: false },
  // Between its blocks, but locked: the text is out and the settings are not.
  weeklyOpenLocked: { schedule: blocks(["20:00", "22:00"]), lock: randomText(8), on: true },
  weeklyBlockedLocked: {
    schedule: blocks(["09:00", "17:00"]),
    lock: until("2026-12-10T09:00-05:00"),
    on: true,
  },
  untilLocked: { schedule: ALWAYS, lock: until("2026-12-10T09:00-05:00"), on: true },
  // Saved before its date passed: by now it is off and has no lock.
  untilPassed: { schedule: ALWAYS, lock: until("2026-11-30T09:00-05:00"), on: true },
  randomOn: { schedule: ALWAYS, lock: randomText(8), on: true },
  randomChallenged: {
    schedule: ALWAYS,
    lock: randomText(8),
    on: true,
    pending: { type: "challenge", words: CHALLENGE },
  },
  randomOff: { schedule: ALWAYS, lock: randomText(8), on: false },
  delayOn: { schedule: ALWAYS, lock: delay(60), on: true },
  delayWaiting: {
    schedule: ALWAYS,
    lock: delay(60),
    on: true,
    pending: { type: "wait", endsAt: NOON.monotonic + 30 * MINUTE },
  },
  delayWaitEnded: {
    schedule: ALWAYS,
    lock: delay(60),
    on: true,
    pending: { type: "wait", endsAt: NOON.monotonic },
  },
  delayOff: { schedule: ALWAYS, lock: delay(60), on: false },
} satisfies Record<string, LockState>;
type StateName = keyof typeof STATES;
const STATE_NAMES = Object.keys(STATES) as StateName[];

/** Whether the text is withheld. */
const BLOCKED: Record<StateName, boolean> = {
  none: false,
  noneOn: true,
  weeklyBlocked: true,
  weeklyOpen: false,
  rangeLocked: true,
  rangeUnlocked: true,
  rangeLockMode: true,
  rangeOff: false,
  weeklyOpenLocked: false,
  weeklyBlockedLocked: true,
  untilLocked: true,
  untilPassed: false,
  randomOn: true,
  randomChallenged: true,
  randomOff: false,
  delayOn: true,
  delayWaiting: true,
  delayWaitEnded: false,
  delayOff: false,
};

/** Whether the entry cannot be turned off or loosened. */
const LOCKED: Record<StateName, boolean> = {
  none: false,
  noneOn: false,
  weeklyBlocked: false,
  weeklyOpen: false,
  rangeLocked: true,
  rangeUnlocked: false,
  rangeLockMode: true,
  rangeOff: false,
  weeklyOpenLocked: true,
  weeklyBlockedLocked: true,
  untilLocked: true,
  untilPassed: false,
  randomOn: true,
  randomChallenged: true,
  randomOff: false,
  delayOn: true,
  delayWaiting: true,
  delayWaitEnded: false,
  delayOff: false,
};

/** A tighter lock of the same type: more locked hours, a later date, more words, a longer wait. */
const TIGHTER: Record<StateName, Lock | undefined> = {
  none: undefined,
  noneOn: undefined,
  weeklyBlocked: undefined,
  weeklyOpen: undefined,
  rangeLocked: unlockIn("20:30", "21:00"),
  rangeUnlocked: unlockIn("11:00", "12:30"),
  rangeLockMode: lockIn("08:00", "18:00"),
  rangeOff: unlockIn("20:30", "21:00"),
  weeklyOpenLocked: randomText(10),
  weeklyBlockedLocked: until("2026-12-20T09:00-05:00"),
  untilLocked: until("2026-12-20T09:00-05:00"),
  untilPassed: undefined,
  randomOn: randomText(10),
  randomChallenged: randomText(10),
  randomOff: randomText(10),
  delayOn: delay(90),
  delayWaiting: delay(90),
  delayWaitEnded: delay(90),
  delayOff: delay(90),
};

/**
 * A looser lock of the same type: fewer locked hours, an earlier (still
 * future) date, fewer words, a shorter wait.
 */
const LOOSER: Record<StateName, Lock | undefined> = {
  none: undefined,
  noneOn: undefined,
  weeklyBlocked: undefined,
  weeklyOpen: undefined,
  rangeLocked: unlockIn("19:00", "22:00"),
  rangeUnlocked: unlockIn("11:00", "14:00"),
  rangeLockMode: lockIn("10:00", "16:00"),
  rangeOff: unlockIn("19:00", "22:00"),
  weeklyOpenLocked: randomText(4),
  weeklyBlockedLocked: until("2026-12-05T09:00-05:00"),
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
  none: unlockIn("20:00", "22:00"),
  noneOn: lockIn("09:00", "17:00"),
  weeklyBlocked: delay(60),
  weeklyOpen: randomText(8),
  rangeLocked: until("2026-12-10T09:00-05:00"),
  rangeUnlocked: until("2026-12-10T09:00-05:00"),
  rangeLockMode: until("2026-12-10T09:00-05:00"),
  rangeOff: until("2026-12-10T09:00-05:00"),
  weeklyOpenLocked: delay(60),
  weeklyBlockedLocked: randomText(8),
  untilLocked: unlockIn("20:00", "22:00"),
  untilPassed: unlockIn("20:00", "22:00"),
  randomOn: delay(60),
  randomChallenged: delay(60),
  randomOff: delay(60),
  delayOn: randomText(8),
  delayWaiting: randomText(8),
  delayWaitEnded: randomText(8),
  delayOff: randomText(8),
};

/** A schedule with blocked time added. Blocked at all times, there is none to add. */
const MORE_BLOCKED: Partial<Record<StateName, Schedule>> = {
  weeklyBlocked: blocks(["08:00", "18:00"]),
  weeklyOpen: blocks(["20:00", "22:00"], ["11:00", "13:00"]),
  weeklyOpenLocked: blocks(["19:00", "23:00"]),
  weeklyBlockedLocked: ALWAYS,
};

/** A schedule with blocked time removed. */
const LESS_BLOCKED: Record<StateName, Schedule> = {
  ...(Object.fromEntries(STATE_NAMES.map((s) => [s, blocks(["09:00", "17:00"])])) as Record<
    StateName,
    Schedule
  >),
  weeklyBlocked: blocks(["10:00", "16:00"]),
  weeklyOpen: blocks(["20:30", "22:00"]),
  weeklyOpenLocked: blocks(["21:00", "22:00"]),
  weeklyBlockedLocked: blocks(["09:00", "12:00"]),
};

const always = () => true;
const whileNotBlocked = (s: StateName) => !BLOCKED[s];
const whileUnlocked = (s: StateName) => !LOCKED[s];
/** An entry with no lock that is on, which gets a lock only once it is off. */
const noLockOn = (s: StateName) => STATES[s].lock.type === "none" && STATES[s].on;

/** One row of the access table from the design doc. */
interface AccessRow {
  action: string;
  /** The action on an entry in state `s`; undefined where the row does not apply. */
  make: (s: StateName) => EntryAction | undefined;
  /** Whether the action should go through for an entry in state `s`. */
  expected: (s: StateName) => boolean;
  /** Whether it went through; by default, whether it was allowed. */
  outcome?: (decision: Decision) => boolean;
  /** Which state stands in the way: a refusal says when that next changes by itself. */
  gate?: "blocked" | "locked";
}

const ACCESS_TABLE: AccessRow[] = [
  {
    action: "Reveal an entry's text",
    make: () => ({ type: "reveal" }),
    expected: whileNotBlocked,
    gate: "blocked",
  },
  {
    action: "Edit an entry's text",
    make: () => ({ type: "editText" }),
    expected: whileNotBlocked,
    gate: "blocked",
  },
  { action: "Rename an entry", make: () => ({ type: "rename" }), expected: always },
  {
    action: "Turn an entry off",
    // With the right words wherever a challenge is showing.
    make: (s) => {
      const { pending } = STATES[s] as LockState;
      return { type: "turnOff", answer: pending?.type === "challenge" ? pending.words.join(" ") : undefined };
    },
    // Already off counts as done. A random text lock lets go once its
    // challenge is answered; asking to turn off an entry with a delay lock
    // only starts its wait, so the entry is still on afterwards.
    expected: (s) => !LOCKED[s] || s === "randomChallenged",
    outcome: (d) => d.allowed && !evaluateLock(d.state, NOON).on,
    gate: "locked",
  },
  {
    action: "Turn an entry on",
    make: () => ({ type: "turnOn" }),
    expected: always,
  },
  {
    action: "Tighten a lock without changing its type",
    make: (s) => TIGHTER[s] && { type: "setLock", lock: TIGHTER[s] },
    expected: always,
  },
  {
    action: "Add blocked time to a schedule",
    make: (s) => MORE_BLOCKED[s] && { type: "setSchedule", schedule: MORE_BLOCKED[s] },
    expected: always,
  },
  {
    action: "Loosen a lock",
    make: (s) => LOOSER[s] && { type: "setLock", lock: LOOSER[s] },
    expected: whileUnlocked,
    gate: "locked",
  },
  {
    action: "Change a lock's type",
    make: (s) => ({ type: "setLock", lock: OTHER_TYPE[s] }),
    expected: (s) => whileUnlocked(s) && !noLockOn(s),
    gate: "locked",
  },
  {
    action: "Remove a lock",
    make: () => ({ type: "setLock", lock: NONE }),
    expected: whileUnlocked,
    gate: "locked",
  },
  {
    action: "Remove blocked time from a schedule",
    make: (s) => ({ type: "setSchedule", schedule: LESS_BLOCKED[s] }),
    expected: whileUnlocked,
    gate: "locked",
  },
  {
    action: "Delete an entry",
    // The text goes with it, unseen, so neither a block nor a lock stands in the way.
    make: () => ({ type: "delete" }),
    expected: always,
  },
];

test("the fake clock's states are blocked and locked as expected", () => {
  for (const name of STATE_NAMES) {
    const { blocked, locked } = evaluateLock(STATES[name], NOON);
    assert.deepEqual({ blocked, locked }, { blocked: BLOCKED[name], locked: LOCKED[name] }, name);
  }
});

for (const { action: label, make, expected, outcome = (d: Decision) => d.allowed, gate } of ACCESS_TABLE) {
  test(`access table: ${label}`, () => {
    for (const name of STATE_NAMES) {
      const action = make(name);
      if (action === undefined) continue;
      const decision = decide(STATES[name], action, NOON);
      assert.equal(outcome(decision), expected(name), `${label} with ${name}: ${reasonOf(decision)}`);
      // A refusal for a blocked or locked entry says when that next changes
      // by itself, if it ever does.
      const gated = gate === "blocked" ? BLOCKED[name] : gate === "locked" && LOCKED[name];
      if (!decision.allowed && gated) {
        const now = evaluateLock(STATES[name], NOON);
        assert.equal(decision.status, 423, `${label} with ${name}`);
        assert.equal(
          decision.changesAt,
          gate === "blocked" ? now.blockChangesAt : now.lockChangesAt,
          `${label} with ${name}`,
        );
      }
    }
  });
}

test("access table: Add an entry, at any time and with any lock and schedule", () => {
  const locks: Lock[] = [NONE, ...STATE_NAMES.map((s) => OTHER_TYPE[s])];
  for (const lock of locks) {
    for (const clock of [NOON, at("2026-12-01T21:00-05:00"), at("2026-12-09T09:00-05:00")]) {
      for (const schedule of [ALWAYS, blocks(["09:00", "17:00"]), blocks()]) {
        // A new entry is its schedule set, then its lock, from NO_LOCK. It
        // starts off, whatever its lock.
        const scheduled = decide(NO_LOCK, { type: "setSchedule", schedule }, clock);
        assert.deepEqual(scheduled, { allowed: true, state: { schedule, lock: NONE, on: false } });
        const decision = decide(allowedState(scheduled), { type: "setLock", lock }, clock);
        assert.deepEqual(decision, { allowed: true, state: { schedule, lock, on: false } });
      }
    }
  }
});

test("a reveal refused while blocked says what the text is waiting for", () => {
  const refusal = (name: StateName) => decide(STATES[name], { type: "reveal" }, NOON);
  assert.deepEqual(refusal("weeklyBlocked"), {
    allowed: false,
    status: 423,
    reason: "This entry is blocked. The block ends Tue, Dec 1, 2026, 17:00 EST.",
    reason12: "This entry is blocked. The block ends Tue, Dec 1, 2026, 5:00 PM EST.",
    changesAt: Date.parse("2026-12-01T17:00-05:00"),
  });
  // Blocked at all times, the text waits for the entry to be turned off.
  assert.deepEqual(refusal("noneOn"), {
    allowed: false,
    status: 423,
    reason: "This entry is blocked. It can be turned off now.",
    reason12: "This entry is blocked. It can be turned off now.",
  });
  assert.deepEqual(refusal("rangeUnlocked"), {
    allowed: false,
    status: 423,
    reason: "This entry is blocked. It can be turned off now.",
    reason12: "This entry is blocked. It can be turned off now.",
  });
  assert.deepEqual(refusal("rangeLocked"), {
    allowed: false,
    status: 423,
    reason: "This entry is blocked. It can be turned off from Tue, Dec 1, 2026, 20:00 EST.",
    reason12: "This entry is blocked. It can be turned off from Tue, Dec 1, 2026, 8:00 PM EST.",
  });
  assert.deepEqual(refusal("untilLocked"), {
    allowed: false,
    status: 423,
    reason: "This entry is blocked. It unlocks Thu, Dec 10, 2026, 09:00 EST.",
    reason12: "This entry is blocked. It unlocks Thu, Dec 10, 2026, 9:00 AM EST.",
    changesAt: Date.parse("2026-12-10T09:00-05:00"),
  });
  assert.deepEqual(refusal("randomOn"), {
    allowed: false,
    status: 423,
    reason: "This entry is blocked. Typing 8 random words turns it off.",
    reason12: "This entry is blocked. Typing 8 random words turns it off.",
  });
  assert.deepEqual(refusal("delayOn"), {
    allowed: false,
    status: 423,
    reason: "This entry is blocked. Asking to turn it off starts a wait of 1 hour.",
    reason12: "This entry is blocked. Asking to turn it off starts a wait of 1 hour.",
  });
  assert.deepEqual(refusal("delayWaiting"), {
    allowed: false,
    status: 423,
    reason: "This entry is blocked. The wait ends Tue, Dec 1, 2026, 12:30 EST.",
    reason12: "This entry is blocked. The wait ends Tue, Dec 1, 2026, 12:30 PM EST.",
    changesAt: Date.parse("2026-12-01T12:30-05:00"),
  });
});

test("a weekly schedule blocks the text inside its blocks and lets it out between them", () => {
  const state = STATES.weeklyBlocked;
  assert.deepEqual(evaluateLock(state, NOON), {
    on: true,
    blocked: true,
    locked: false,
    canTurnOff: true,
    blockChangesAt: Date.parse("2026-12-01T17:00-05:00"),
    lockChangesAt: undefined,
  });
  assert.equal(decide(state, { type: "reveal" }, NOON).allowed, false);

  // The block ends by itself, and the next one starts a week later.
  const after = at("2026-12-01T17:00-05:00");
  assert.deepEqual(evaluateLock(state, after), {
    on: true,
    blocked: false,
    locked: false,
    canTurnOff: true,
    blockChangesAt: Date.parse("2026-12-08T09:00-05:00"),
    lockChangesAt: undefined,
  });
  assert.equal(decide(state, { type: "reveal" }, after).allowed, true);

  // A weekly schedule with no blocks never blocks.
  const empty = evaluateLock({ schedule: blocks(), lock: randomText(8), on: true }, NOON);
  assert.deepEqual(
    { blocked: empty.blocked, locked: empty.locked, blockChangesAt: empty.blockChangesAt },
    { blocked: false, locked: true, blockChangesAt: undefined },
  );
});

test("between its blocks, a locked entry shows its text but keeps its settings", () => {
  const state = STATES.weeklyOpenLocked;
  assert.equal(decide(state, { type: "reveal" }, NOON).allowed, true);
  assert.equal(decide(state, { type: "editText" }, NOON).allowed, true);
  assert.equal(decide(state, { type: "delete" }, NOON).allowed, true);

  const refusals: [EntryAction, RegExp][] = [
    [{ type: "turnOff" }, /no words to check the answer against/],
    [{ type: "setSchedule", schedule: blocks(["21:00", "22:00"]) }, /blocked time can only be added, not removed/],
    [{ type: "setSchedule", schedule: blocks() }, /blocked time can only be added, not removed/],
    [{ type: "setLock", lock: NONE }, /only be removed or changed to another type while/],
  ];
  for (const [action, reason] of refusals) {
    const decision = decide(state, action, NOON);
    assert.equal(decision.allowed, false, action.type);
    assert.match(reasonOf(decision), reason);
  }

  // Blocked time can still be added, up to all of it.
  for (const schedule of [blocks(["20:00", "22:00"], ["06:00", "07:00"]), blocks(["18:00", "23:00"]), ALWAYS]) {
    const decision = decide(state, { type: "setSchedule", schedule }, NOON);
    assert.deepEqual(decision, { allowed: true, state: { ...state, schedule } });
  }
});

test("a time range lock unlocks by the hour, and the entry stays blocked until it is turned off", () => {
  const state = STATES.rangeUnlocked;
  assert.deepEqual(evaluateLock(state, NOON), {
    on: true,
    blocked: true,
    locked: false,
    canTurnOff: true,
    blockChangesAt: undefined,
    lockChangesAt: Date.parse("2026-12-01T13:00-05:00"),
  });
  // Unlocked hours do not let the text out by themselves.
  assert.equal(decide(state, { type: "reveal" }, NOON).allowed, false);

  const after = at("2026-12-01T13:00-05:00");
  assert.deepEqual(evaluateLock(state, after), {
    on: true,
    blocked: true,
    locked: true,
    canTurnOff: false,
    blockChangesAt: undefined,
    lockChangesAt: Date.parse("2026-12-08T11:00-05:00"),
  });
  const tooLate = decide(state, { type: "turnOff" }, after);
  assert.equal(
    reasonOf(tooLate),
    "The entry can only be turned off in its unlocked hours. It unlocks Tue, Dec 8, 2026, 11:00 EST.",
  );

  // Turned off in its unlocked hours, it stays off after they end.
  const off = allowedState(decide(state, { type: "turnOff" }, NOON));
  assert.equal(off.on, false);
  const later = at("2026-12-03T12:00-05:00");
  assert.deepEqual(evaluateLock(off, later), {
    on: false,
    blocked: false,
    locked: false,
    canTurnOff: false,
    blockChangesAt: undefined,
    lockChangesAt: undefined,
  });
  assert.equal(decide(off, { type: "reveal" }, later).allowed, true);

  // Turning it back on blocks and locks it at once, outside those hours.
  const on = allowedState(decide(off, { type: "turnOn" }, later));
  assert.deepEqual(on, state);
  assert.deepEqual(
    { blocked: evaluateLock(on, later).blocked, locked: evaluateLock(on, later).locked },
    { blocked: true, locked: true },
  );
});

test("a time range lock in lock mode is locked inside its range", () => {
  const state = STATES.rangeLockMode;
  assert.deepEqual(
    { locked: evaluateLock(state, NOON).locked, lockChangesAt: evaluateLock(state, NOON).lockChangesAt },
    { locked: true, lockChangesAt: Date.parse("2026-12-01T17:00-05:00") },
  );
  const evening = at("2026-12-01T18:00-05:00");
  assert.deepEqual(
    { locked: evaluateLock(state, evening).locked, lockChangesAt: evaluateLock(state, evening).lockChangesAt },
    { locked: false, lockChangesAt: Date.parse("2026-12-08T09:00-05:00") },
  );
  assert.equal(allowedState(decide(state, { type: "turnOff" }, evening)).on, false);
});

test("a time range lock is tighter when it has every locked hour of the other", () => {
  const tighter = (next: Lock, current: Lock) => isTighter(next, current);
  // Fewer unlocked hours, or more locked ones.
  assert.equal(tighter(unlockIn("20:30", "21:00"), unlockIn("20:00", "22:00")), true);
  assert.equal(tighter(unlockIn("20:00", "22:01"), unlockIn("20:00", "22:00")), false);
  assert.equal(tighter(unlockIn("19:00", "21:00"), unlockIn("20:00", "22:00")), false);
  assert.equal(tighter(lockIn("08:00", "18:00"), lockIn("09:00", "17:00")), true);
  assert.equal(tighter(lockIn("09:30", "17:00"), lockIn("09:00", "17:00")), false);
  // The mode can change, as long as no locked hour is lost.
  assert.equal(tighter(unlockIn("17:00", "09:00"), lockIn("09:00", "17:00")), true);
  assert.equal(tighter(lockIn("09:00", "17:00"), unlockIn("17:00", "09:00")), false);
  // A day taken out of an unlock range adds locked hours; out of a lock range, it removes them.
  const days = (lock: Lock, days: Weekday[]): Lock => ({ ...lock, days } as Lock);
  assert.equal(tighter(unlockIn("20:00", "22:00"), days(unlockIn("20:00", "22:00"), [1, TUE])), true);
  assert.equal(tighter(lockIn("09:00", "17:00"), days(lockIn("09:00", "17:00"), [1, TUE])), false);
});

test("a schedule covers another when it blocks at every moment the other does", () => {
  const weekdays: Schedule = {
    type: "weekly",
    blocks: [{ days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" }],
  };
  const wholeWeek: Schedule = {
    type: "weekly",
    blocks: [{ days: EVERY_DAY, start: "00:00", end: "00:00" }],
  };
  assert.equal(covers(ALWAYS, weekdays), true);
  assert.equal(covers(ALWAYS, ALWAYS), true);
  assert.equal(covers(weekdays, ALWAYS), false);
  // Blocks that fill the week are as good as blocked at all times.
  assert.equal(covers(wholeWeek, ALWAYS), true);
  assert.equal(covers(weekdays, blocks(["09:00", "17:00"])), true);
  assert.equal(covers(blocks(["09:00", "17:00"]), weekdays), false);
  assert.equal(covers(blocks(), blocks()), true);
  assert.equal(covers(blocks(), blocks(["09:00", "09:01"])), false);
});

test("when an until-date lock's date passes, the entry turns off by itself and has no lock", () => {
  const state = STATES.untilLocked;
  const date = Date.parse("2026-12-10T09:00-05:00");
  assert.deepEqual(evaluateLock(state, at("2026-12-10T08:59:59.999-05:00")), {
    on: true,
    blocked: true,
    locked: true,
    canTurnOff: false,
    blockChangesAt: date,
    lockChangesAt: date,
  });
  assert.deepEqual(evaluateLock(state, { ...NOON, now: date }), {
    on: false,
    blocked: false,
    locked: false,
    canTurnOff: false,
    blockChangesAt: undefined,
    lockChangesAt: undefined,
  });

  // The lock is over from that moment, and not before.
  const before = at("2026-12-10T08:59:59.999-05:00");
  assert.equal(settleLock(state, before), state);
  assert.deepEqual(settleLock(state, { ...NOON, now: date }), NO_LOCK);
  // A date that passes while the entry is off ends the lock the same way.
  const off: LockState = { ...state, on: false };
  assert.equal(settleLock(off, before), off);
  assert.deepEqual(settleLock(off, { ...NOON, now: date }), NO_LOCK);

  // Turned back on, it has no lock, and can be turned off again at any time.
  const later = at("2026-12-11T09:00-05:00");
  const backOn = allowedState(decide(state, { type: "turnOn" }, later));
  assert.deepEqual(backOn, STATES.noneOn);
  assert.equal(evaluateLock(backOn, later).locked, false);
  assert.deepEqual(decide(backOn, { type: "turnOff" }, later), { allowed: true, state: NO_LOCK });
  // To lock it again, it is given a new lock while it is off.
  const redated = allowedState(decide(state, { type: "setLock", lock: until("2026-12-24T09:00-05:00") }, later));
  assert.equal(evaluateLock(redated, later).on, false);
  const relocked = allowedState(decide(redated, { type: "turnOn" }, later));
  assert.equal(evaluateLock(relocked, later).locked, true);
});

test("a block ends early when the entry turns off inside it, and never starts after", () => {
  const untilThree = until("2026-12-01T15:00-05:00");
  const three = Date.parse("2026-12-01T15:00-05:00");
  // Blocked until 17:00, but the entry turns off at 15:00.
  const inside: LockState = { schedule: blocks(["09:00", "17:00"]), lock: untilThree, on: true };
  assert.equal(evaluateLock(inside, NOON).blockChangesAt, three);
  // The date comes after the block has ended by itself.
  assert.equal(
    evaluateLock(STATES.weeklyBlockedLocked, NOON).blockChangesAt,
    Date.parse("2026-12-01T17:00-05:00"),
  );
  // The 20:00 block would start after the entry has turned off.
  const before: LockState = { schedule: blocks(["20:00", "22:00"]), lock: untilThree, on: true };
  assert.deepEqual(
    { blocked: evaluateLock(before, NOON).blocked, blockChangesAt: evaluateLock(before, NOON).blockChangesAt },
    { blocked: false, blockChangesAt: undefined },
  );
  // A running wait ends a block the same way.
  const waiting: LockState = {
    schedule: blocks(["09:00", "17:00"]),
    lock: delay(60),
    on: true,
    pending: { type: "wait", endsAt: NOON.monotonic + 30 * MINUTE },
  };
  assert.equal(evaluateLock(waiting, NOON).blockChangesAt, NOON.now + 30 * MINUTE);
});

test("a random text lock lets go only for the words of its current challenge", () => {
  const started = decide(STATES.randomOn, { type: "startChallenge", words: CHALLENGE }, NOON);
  assert.deepEqual(allowedState(started), STATES.randomChallenged);
  // Only an entry that is on with a random text lock has words to type.
  for (const state of [STATES.randomOff, STATES.rangeLocked, NO_LOCK]) {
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
  assert.deepEqual(allowedState(off), STATES.randomOff);

  // Turning the entry on, or setting the lock again, drops the challenge.
  assert.deepEqual(allowedState(decide(STATES.randomChallenged, { type: "turnOn" }, NOON)), STATES.randomOn);
  const tighter = decide(STATES.randomChallenged, { type: "setLock", lock: randomText(10) }, NOON);
  assert.deepEqual(allowedState(tighter), { schedule: ALWAYS, lock: randomText(10), on: true });
});

test("a delay lock's wait runs on the monotonic clock, so changing the system clock does not shorten it", () => {
  const waiting = allowedState(decide(STATES.delayOn, { type: "turnOff" }, NOON));
  assert.deepEqual(waiting, {
    schedule: ALWAYS,
    lock: delay(60),
    on: true,
    pending: { type: "wait", endsAt: NOON.monotonic + 60 * MINUTE },
  });
  assert.deepEqual(evaluateLock(waiting, NOON), {
    on: true,
    blocked: true,
    locked: true,
    canTurnOff: false,
    blockChangesAt: NOON.now + 60 * MINUTE,
    lockChangesAt: NOON.now + 60 * MINUTE,
  });

  // Asking again does not restart the wait.
  const askedAgain = decide(waiting, { type: "turnOff" }, at("2026-12-01T12:10-05:00", 10 * MINUTE));
  assert.deepEqual(allowedState(askedAgain), waiting);

  // A week later on the system clock, but 59 minutes on the monotonic clock:
  // still locked. Only the end shown moves with the system clock.
  const clockForward = at("2026-12-08T12:00-05:00", 59 * MINUTE);
  assert.equal(evaluateLock(waiting, clockForward).locked, true);
  assert.equal(evaluateLock(waiting, clockForward).lockChangesAt, clockForward.now + MINUTE);
  assert.equal(decide(waiting, { type: "reveal" }, clockForward).allowed, false);
  assert.equal(settleLock(waiting, clockForward), waiting);

  // An hour on the monotonic clock, even with the system clock set back:
  // the entry is off.
  const clockBack = at("2026-11-01T12:00-05:00", 60 * MINUTE);
  assert.deepEqual(evaluateLock(waiting, clockBack), {
    on: false,
    blocked: false,
    locked: false,
    canTurnOff: false,
    blockChangesAt: undefined,
    lockChangesAt: undefined,
  });
  assert.equal(decide(waiting, { type: "reveal" }, clockBack).allowed, true);
  assert.deepEqual(settleLock(waiting, clockBack), STATES.delayOff);
});

test("turning an entry with a delay lock on, or setting the lock again, cancels its wait", () => {
  assert.deepEqual(allowedState(decide(STATES.delayWaiting, { type: "turnOn" }, NOON)), STATES.delayOn);
  const longer = decide(STATES.delayWaiting, { type: "setLock", lock: delay(90) }, NOON);
  assert.deepEqual(allowedState(longer), { schedule: ALWAYS, lock: delay(90), on: true });

  // Turned back on after its wait has ended, it needs a new wait.
  const relocked = allowedState(decide(STATES.delayWaitEnded, { type: "turnOn" }, NOON));
  assert.deepEqual(relocked, STATES.delayOn);
  assert.equal(evaluateLock(relocked, NOON).locked, true);
});

test("only turning an entry on turns it on: a new lock or schedule leaves it on or off as it was", () => {
  const { schedule, lock } = STATES.rangeOff;
  const same = decide(STATES.rangeOff, { type: "setLock", lock }, NOON);
  assert.deepEqual(same, { allowed: true, state: STATES.rangeOff });
  const changed = decide(STATES.rangeOff, { type: "setLock", lock: OTHER_TYPE.rangeOff }, NOON);
  assert.deepEqual(changed, { allowed: true, state: { schedule, lock: OTHER_TYPE.rangeOff, on: false } });
  const changedWhileOn = decide(STATES.rangeUnlocked, { type: "setLock", lock: OTHER_TYPE.rangeUnlocked }, NOON);
  assert.deepEqual(changedWhileOn, {
    allowed: true,
    state: { schedule: STATES.rangeUnlocked.schedule, lock: OTHER_TYPE.rangeUnlocked, on: true },
  });

  // An entry whose date has passed is off with no lock, so it takes a new
  // date, stays off, and can then be turned back on.
  const newDate = allowedState(decide(STATES.untilPassed, { type: "setLock", lock: STATES.untilLocked.lock }, NOON));
  assert.deepEqual(newDate, { ...STATES.untilLocked, on: false });
  assert.deepEqual(allowedState(decide(newDate, { type: "turnOn" }, NOON)), STATES.untilLocked);

  // Removing the lock leaves the entry off, or on, as it was.
  const removed = decide(STATES.rangeOff, { type: "setLock", lock: NONE }, NOON);
  assert.deepEqual(removed, { allowed: true, state: NO_LOCK });
  const removedWhileOn = decide(STATES.rangeUnlocked, { type: "setLock", lock: NONE }, NOON);
  assert.deepEqual(removedWhileOn, { allowed: true, state: STATES.noneOn });
  // An entry whose date has passed is off, whatever was saved.
  const removedAfterDate = decide(STATES.untilPassed, { type: "setLock", lock: NONE }, NOON);
  assert.deepEqual(removedAfterDate, { allowed: true, state: NO_LOCK });

  // A new schedule leaves the entry on or off as it was, and keeps a
  // challenge or a running wait.
  for (const name of ["rangeOff", "randomOff", "noneOn", "randomChallenged", "delayWaiting"] as const) {
    const decision = decide(STATES[name], { type: "setSchedule", schedule: ALWAYS }, NOON);
    assert.deepEqual(decision, { allowed: true, state: STATES[name] }, name);
  }
  const weekly = blocks(["09:00", "17:00"]);
  const offStill = decide(STATES.rangeOff, { type: "setSchedule", schedule: weekly }, NOON);
  assert.deepEqual(offStill, { allowed: true, state: { ...STATES.rangeOff, schedule: weekly } });

  // An entry with no lock is turned on and off by hand.
  const on = allowedState(decide(NO_LOCK, { type: "turnOn" }, NOON));
  assert.deepEqual(on, STATES.noneOn);
  assert.deepEqual(allowedState(decide(on, { type: "turnOff" }, NOON)), NO_LOCK);
});

test("an entry with no lock gets another lock type only while it is off", () => {
  for (const name of ["noneOn", "weeklyBlocked", "weeklyOpen"] as const) {
    const decision = decide(STATES[name], { type: "setLock", lock: randomText(4) }, NOON);
    assert.equal(!decision.allowed && decision.status, 409, name);
    assert.match(reasonOf(decision), /Turn it off first/, name);
    // Keeping no lock changes nothing, and is allowed.
    assert.equal(decide(STATES[name], { type: "setLock", lock: NONE }, NOON).allowed, true, name);
  }
  // Off, it can, and stays off until it is turned on.
  const locked = decide(NO_LOCK, { type: "setLock", lock: randomText(4) }, NOON);
  assert.deepEqual(locked, { allowed: true, state: { ...NO_LOCK, lock: randomText(4) } });
});

test("refuses a time range with no unlocked hours, on creation and when tightening", () => {
  const allWeek: Lock = { type: "timeRange", mode: "lock", days: EVERY_DAY, start: "00:00", end: "00:00" };
  const overlapping: Lock = { type: "timeRange", mode: "lock", days: EVERY_DAY, start: "06:00", end: "06:00" };
  const noDays: Lock = { type: "timeRange", mode: "unlock", days: [], start: "09:00", end: "17:00" };
  for (const lock of [allWeek, overlapping, noDays]) {
    for (const state of [NO_LOCK, STATES.rangeLocked]) {
      const decision = decide(state, { type: "setLock", lock }, NOON);
      assert.equal(decision.allowed, false);
      assert.equal(!decision.allowed && decision.status, 400);
      assert.match(reasonOf(decision), /no unlocked hours/);
    }
  }
  // One unlocked minute a week is enough.
  const almost: Lock = { type: "timeRange", mode: "lock", days: EVERY_DAY, start: "00:01", end: "00:00" };
  assert.equal(decide(NO_LOCK, { type: "setLock", lock: almost }, NOON).allowed, true);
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
    ["rangeLocked", LOOSER.rangeLocked!, /locked hours can only be added, not removed/],
    ["rangeLockMode", LOOSER.rangeLockMode!, /locked hours can only be added, not removed/],
    ["untilLocked", LOOSER.untilLocked!, /the date can only be moved later/],
    ["untilLocked", NONE, /only be removed or changed to another type while/],
    ["randomOn", LOOSER.randomOn!, /the number of words can only be raised/],
    ["delayWaiting", LOOSER.delayWaiting!, /the wait can only be made longer/],
    ["delayOn", OTHER_TYPE.delayOn, /only be removed or changed to another type while/],
  ];
  for (const [name, lock, reason] of cases) {
    assert.match(reasonOf(decide(STATES[name], { type: "setLock", lock }, NOON)), reason);
  }
});

test("parses locks and schedules into their stored form", () => {
  assert.deepEqual(parseLock({ type: "none" }), { type: "none" });
  const range = parseLock({ start: "22:00", days: [5, 1, 5, 0], end: "02:00", mode: "unlock", type: "timeRange" });
  assert.deepEqual(range, { type: "timeRange", mode: "unlock", days: [0, 1, 5], start: "22:00", end: "02:00" });
  // The stored text depends on the order of the fields too.
  assert.equal(
    JSON.stringify(range),
    '{"type":"timeRange","mode":"unlock","days":[0,1,5],"start":"22:00","end":"02:00"}',
  );
  assert.deepEqual(parseLock({ type: "until", until: "2026-12-10T09:00-05:00" }), {
    type: "until",
    until: "2026-12-10T14:00:00.000Z",
  });
  assert.deepEqual(parseLock({ type: "randomText", words: 100 }), { type: "randomText", words: 100 });
  assert.deepEqual(parseLock({ type: "delay", minutes: 43_200 }), { type: "delay", minutes: 43_200 });

  assert.deepEqual(parseSchedule({ type: "always" }), { type: "always" });
  assert.deepEqual(parseSchedule({ type: "weekly", blocks: [] }), { type: "weekly", blocks: [] });
  assert.deepEqual(
    parseSchedule({ type: "weekly", blocks: [{ end: "02:00", days: [5, 1, 5, 0], start: "22:00" }] }),
    { type: "weekly", blocks: [{ days: [0, 1, 5], start: "22:00", end: "02:00" }] },
  );
});

test("rejects malformed locks and schedules with a message that says what is wrong", () => {
  const range = { type: "timeRange", mode: "lock", days: [1], start: "09:00", end: "17:00" };
  const block = { days: [1], start: "09:00", end: "17:00" };
  const locks: [unknown, RegExp][] = [
    [null, /needs a type/],
    [{ type: "forever" }, /must be "none", "timeRange", "until", "randomText" or "delay"/],
    [{ type: "none", days: [] }, /unknown field "days"/],
    [{ type: "timeRange" }, /needs a mode: "lock" or "unlock"/],
    [{ ...range, mode: "open" }, /needs a mode: "lock" or "unlock"/],
    [{ ...range, days: [] }, /The time range needs at least one day/],
    [{ ...range, days: [7] }, /The time range needs at least one day/],
    [{ ...range, days: [1.5] }, /needs at least one day/],
    [{ ...range, days: undefined }, /needs at least one day/],
    [{ ...range, start: "24:00" }, /The time range needs a start time as HH:MM/],
    [{ ...range, end: "9:00" }, /The time range needs an end time as HH:MM/],
    [{ ...range, windows: [] }, /The lock has an unknown field "windows"/],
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
  const schedules: [unknown, RegExp][] = [
    [null, /A schedule needs a type: "always" or "weekly"/],
    ["always", /A schedule needs a type/],
    [{ type: "daily" }, /must be "always" or "weekly"/],
    [{ type: "always", blocks: [] }, /The schedule has an unknown field "blocks"/],
    [{ type: "weekly" }, /needs a list of blocks/],
    [{ type: "weekly", blocks: Array(501).fill(block) }, /at most 500 blocks/],
    [{ type: "weekly", blocks: [null] }, /Block 1 must be an object/],
    [{ type: "weekly", blocks: [{ ...block, days: [] }] }, /Block 1 needs at least one day/],
    [{ type: "weekly", blocks: [block, { ...block, days: [7] }] }, /Block 2 needs at least one day/],
    [{ type: "weekly", blocks: [{ ...block, start: "24:00" }] }, /Block 1 needs a start time as HH:MM/],
    [{ type: "weekly", blocks: [{ ...block, end: "9:00" }] }, /Block 1 needs an end time as HH:MM/],
    [{ type: "weekly", blocks: [{ ...block, mode: "lock" }] }, /Block 1 has an unknown field "mode"/],
  ];
  for (const [parse, cases] of [[parseLock, locks], [parseSchedule, schedules]] as const) {
    for (const [input, message] of cases) {
      assert.throws(
        () => parse(input),
        (err) => err instanceof InvalidLockError && message.test(err.message),
        JSON.stringify(input),
      );
    }
  }
});

function reasonOf(decision: Decision): string {
  return decision.allowed ? "allowed" : decision.reason;
}

function allowedState(decision: Decision): LockState {
  assert.equal(decision.allowed, true, reasonOf(decision));
  return (decision as Extract<Decision, { allowed: true }>).state;
}
