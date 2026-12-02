import assert from "node:assert/strict";
import { test } from "node:test";
import type { TimeRange, Weekday } from "@coldbox/shared";
import {
  ALL_WEEK,
  compileRanges,
  complement,
  hoursAt,
  isWithin,
  toRanges,
} from "../src/schedule.ts";

const NY = "America/New_York";
const SUN = 0, MON = 1, TUE = 2, WED = 3, SAT = 6;
const EVERY_DAY: Weekday[] = [0, 1, 2, 3, 4, 5, 6];

/** A time range, which these tests call a window. */
function win(days: Weekday[], start: string, end: string): TimeRange {
  return { days, start, end };
}

/**
 * Checks the windows at each time in `checks`: whether it is inside one, and
 * when that next changes. Times carry their UTC offset, so the expected
 * instants do not depend on the code under test.
 */
function assertSchedule(
  windows: TimeRange[],
  checks: [at: string, inside: boolean, changesAt: string | undefined][],
  timeZone = NY,
): void {
  const hours = compileRanges(windows);
  for (const [at, inside, changesAt] of checks) {
    const state = hoursAt(hours, Date.parse(at), timeZone);
    assert.deepEqual(
      { inside: state.inside, changesAt: state.changesAt && new Date(state.changesAt).toISOString() },
      { inside, changesAt: changesAt && new Date(changesAt).toISOString() },
      `at ${at}`,
    );
  }
}

test("a window is open from its start up to, not including, its end", () => {
  // 2026-12-01 is a Tuesday.
  assertSchedule(
    [win([TUE], "09:00", "17:00")],
    [
      ["2026-12-01T08:59:59-05:00", false, "2026-12-01T09:00-05:00"],
      ["2026-12-01T09:00-05:00", true, "2026-12-01T17:00-05:00"],
      ["2026-12-01T16:59:59.999-05:00", true, "2026-12-01T17:00-05:00"],
      ["2026-12-01T17:00-05:00", false, "2026-12-08T09:00-05:00"],
      ["2026-12-02T09:00-05:00", false, "2026-12-08T09:00-05:00"],
    ],
  );
});

test("a window that ends before its start runs past midnight", () => {
  assertSchedule(
    [win([MON], "22:00", "02:00")],
    [
      ["2026-11-30T21:59-05:00", false, "2026-11-30T22:00-05:00"],
      ["2026-11-30T23:30-05:00", true, "2026-12-01T02:00-05:00"],
      ["2026-12-01T01:59-05:00", true, "2026-12-01T02:00-05:00"],
      ["2026-12-01T02:00-05:00", false, "2026-12-07T22:00-05:00"],
      // The window belongs to the day it starts on: early Monday is Sunday night.
      ["2026-11-30T01:00-05:00", false, "2026-11-30T22:00-05:00"],
    ],
  );
});

test("equal start and end times mean 24 hours", () => {
  assertSchedule(
    [win([WED], "09:00", "09:00")],
    [
      ["2026-12-02T08:59-05:00", false, "2026-12-02T09:00-05:00"],
      ["2026-12-02T09:00-05:00", true, "2026-12-03T09:00-05:00"],
      ["2026-12-03T08:59-05:00", true, "2026-12-03T09:00-05:00"],
      ["2026-12-03T09:00-05:00", false, "2026-12-09T09:00-05:00"],
    ],
  );
});

test("a Saturday night window runs into Sunday morning", () => {
  assertSchedule(
    [win([SAT], "22:00", "02:00")],
    [
      ["2026-11-29T01:00-05:00", true, "2026-11-29T02:00-05:00"],
      ["2026-11-29T02:00-05:00", false, "2026-12-05T22:00-05:00"],
      ["2026-12-05T22:30-05:00", true, "2026-12-06T02:00-05:00"],
    ],
  );
});

test("windows that touch or overlap act as one", () => {
  assertSchedule(
    [win([MON], "09:00", "12:00"), win([MON], "12:00", "15:00"), win([MON], "14:00", "16:00")],
    [["2026-11-30T10:00-05:00", true, "2026-11-30T16:00-05:00"]],
  );
  // Every day from 22:00 to 22:00 covers the whole week, so it never closes.
  assertSchedule([win(EVERY_DAY, "22:00", "22:00")], [["2026-12-01T12:00-05:00", true, undefined]]);
  // Sunday 00:00 to Saturday 24:00 joins up across the end of the week too.
  assertSchedule(
    [win(EVERY_DAY, "00:00", "00:00")],
    [["2026-12-05T23:59-05:00", true, undefined]],
  );
});

test("finds the next window several days away", () => {
  assertSchedule(
    [win([SUN, WED], "18:00", "19:00")],
    [
      ["2026-12-03T10:00-05:00", false, "2026-12-06T18:00-05:00"],
      ["2026-12-06T19:00-05:00", false, "2026-12-09T18:00-05:00"],
    ],
  );
});

test("follows the wall clock when the clocks go forward", () => {
  // In New York, 2027-03-14 02:00 EST jumps to 03:00 EDT (07:00 UTC).
  // A window from 01:00 to 04:00 lasts two real hours that night.
  assertSchedule(
    [win([SUN], "01:00", "04:00")],
    [["2027-03-14T01:30-05:00", true, "2027-03-14T04:00-04:00"]],
  );
  // A window inside the skipped hour does not open that night.
  assertSchedule(
    [win([SUN], "02:00", "02:30")],
    [["2027-03-13T12:00-05:00", false, "2027-03-21T02:00-04:00"]],
  );
  // One that starts in the skipped hour opens when the clock lands at 03:00.
  assertSchedule(
    [win([SUN], "02:30", "04:00")],
    [["2027-03-14T01:30-05:00", false, "2027-03-14T03:00-04:00"]],
  );
});

test("follows the wall clock when the clocks go back", () => {
  // In New York, 2026-11-01 02:00 EDT falls back to 01:00 EST (06:00 UTC),
  // so 01:00 to 02:00 happens twice.
  assertSchedule(
    [win([SUN], "01:30", "01:45")],
    [
      ["2026-11-01T01:00-04:00", false, "2026-11-01T01:30-04:00"],
      ["2026-11-01T01:35-04:00", true, "2026-11-01T01:45-04:00"],
      ["2026-11-01T01:50-04:00", false, "2026-11-01T01:30-05:00"],
      ["2026-11-01T01:35-05:00", true, "2026-11-01T01:45-05:00"],
    ],
  );
  // A window from 01:00 to 03:00 lasts three real hours that night.
  assertSchedule(
    [win([SUN], "01:00", "03:00")],
    [["2026-11-01T01:00-04:00", true, "2026-11-01T03:00-05:00"]],
  );
});

test("reads windows in the configured time zone", () => {
  const windows = [win([TUE], "09:00", "17:00")];
  // 15:00 UTC is 10:00 in New York but 00:00 the next day in Tokyo.
  assertSchedule(windows, [["2026-12-01T15:00Z", true, "2026-12-01T22:00Z"]], NY);
  assertSchedule(windows, [["2026-12-01T15:00Z", false, "2026-12-08T00:00Z"]], "Asia/Tokyo");
  assertSchedule(windows, [["2026-12-01T15:00Z", true, "2026-12-01T17:00Z"]], "UTC");
});

test("hours are within others when they hold no moment the others lack", () => {
  const current = compileRanges([win([MON, TUE], "09:00", "17:00"), win([SAT], "22:00", "02:00")]);
  const within = (windows: TimeRange[]) => isWithin(compileRanges(windows), current);

  assert.equal(within([win([MON, TUE], "09:00", "17:00"), win([SAT], "22:00", "02:00")]), true, "same");
  assert.equal(within([win([MON, TUE], "09:00", "17:00")]), true, "a window removed");
  assert.equal(within([win([MON], "09:00", "17:00")]), true, "a day removed");
  assert.equal(within([win([TUE], "10:00", "12:00"), win([TUE], "13:00", "16:00")]), true, "split");
  assert.equal(within([win([SAT], "23:00", "01:00")]), true, "a shorter overnight window");
  assert.equal(within([win([SUN], "00:00", "01:30")]), true, "only its Sunday-morning part");

  assert.equal(within([win([WED], "09:00", "17:00")]), false, "a day added");
  assert.equal(within([win([MON], "08:59", "17:00")]), false, "lengthened");
  assert.equal(within([win([MON], "10:00", "18:00")]), false, "moved");
  assert.equal(within([win([SAT], "22:00", "02:01")]), false, "overnight lengthened");
  assert.equal(
    isWithin(
      compileRanges([win([MON], "10:00", "16:00")]),
      compileRanges([win([MON], "09:00", "12:00"), win([MON], "12:00", "17:00")]),
    ),
    true,
    "inside two windows that touch",
  );
  assert.equal(within([]), true, "no hours at all");
  assert.equal(isWithin(current, ALL_WEEK), true, "anything is within the whole week");
  assert.equal(isWithin(ALL_WEEK, current), false);
  assert.equal(isWithin(ALL_WEEK, compileRanges([win(EVERY_DAY, "06:00", "06:00")])), true);
});

test("the complement holds exactly the hours the others do not", () => {
  const windows = [win([MON], "09:00", "17:00"), win([SAT], "22:00", "02:00")];
  // Open and closed swap, and change at the same moments.
  const checks: [string, boolean, string][] = [
    ["2026-11-30T08:00-05:00", false, "2026-11-30T09:00-05:00"],
    ["2026-11-30T09:00-05:00", true, "2026-11-30T17:00-05:00"],
    ["2026-11-30T17:00-05:00", false, "2026-12-05T22:00-05:00"],
    ["2026-12-05T23:00-05:00", true, "2026-12-06T02:00-05:00"],
    ["2026-12-06T01:00-05:00", true, "2026-12-06T02:00-05:00"],
    ["2026-12-06T02:00-05:00", false, "2026-12-07T09:00-05:00"],
  ];
  const hours = compileRanges(windows);
  const rest = complement(hours);
  for (const [at, inside, changesAt] of checks) {
    const t = Date.parse(at);
    assert.deepEqual(hoursAt(hours, t, NY), { inside, changesAt: Date.parse(changesAt) }, at);
    assert.deepEqual(hoursAt(rest, t, NY), { inside: !inside, changesAt: Date.parse(changesAt) }, at);
  }
  assert.deepEqual(complement(rest), hours);

  // Nothing is left of the whole week, and the whole week of nothing.
  assert.deepEqual(complement(ALL_WEEK), compileRanges([]));
  assert.deepEqual(complement(compileRanges([])), ALL_WEEK);
  assert.deepEqual(hoursAt(ALL_WEEK, Date.parse("2026-12-01T12:00-05:00"), NY), {
    inside: true,
    changesAt: undefined,
  });
});

test("hours turn back into time ranges that each stay within a day", () => {
  // Tuesday evening, and Saturday night into Sunday morning.
  const windows = [win([TUE], "20:00", "22:00"), win([SAT], "22:00", "02:00")];
  assert.deepEqual(toRanges(compileRanges(windows)), [
    win([SUN], "00:00", "02:00"),
    win([TUE], "20:00", "22:00"),
    win([SAT], "22:00", "00:00"),
  ]);
  // Days with the same times share a range; a whole day runs 00:00 to 00:00.
  assert.deepEqual(toRanges(complement(compileRanges([win([TUE], "20:00", "22:00")]))), [
    win([0, 1, 3, 4, 5, 6], "00:00", "00:00"),
    win([TUE], "00:00", "20:00"),
    win([TUE], "22:00", "00:00"),
  ]);
  assert.deepEqual(toRanges(ALL_WEEK), [win(EVERY_DAY, "00:00", "00:00")]);
  assert.deepEqual(toRanges(compileRanges([])), []);

  // Whatever the hours, the ranges compile back to them.
  const cases = [
    windows,
    [win(EVERY_DAY, "09:00", "17:00"), win([MON, WED], "23:30", "00:15")],
    [win([SAT], "12:00", "12:00")],
    [win(EVERY_DAY, "00:01", "00:00")],
  ];
  for (const ranges of cases) {
    for (const hours of [compileRanges(ranges), complement(compileRanges(ranges))]) {
      assert.deepEqual(compileRanges(toRanges(hours)), hours, JSON.stringify(ranges));
    }
  }
});
