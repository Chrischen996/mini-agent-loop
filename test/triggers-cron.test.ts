import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { nextCronFire, parseCron } from "../src/triggers/cron.ts";

describe("parseCron", () => {
  it("expands wildcards and single values", () => {
    const schedule = parseCron("0 9 * * *");
    assert.deepEqual([...schedule.minutes], [0]);
    assert.deepEqual([...schedule.hours], [9]);
    assert.equal(schedule.daysOfMonth.size, 31);
    assert.equal(schedule.months.size, 12);
    assert.equal(schedule.daysOfWeek.size, 7);
  });

  it("expands ranges and steps", () => {
    const schedule = parseCron("*/15 0-6/2 1,15 * 1-5");
    assert.deepEqual([...schedule.minutes].sort((a, b) => a - b), [0, 15, 30, 45]);
    assert.deepEqual([...schedule.hours].sort((a, b) => a - b), [0, 2, 4, 6]);
    assert.deepEqual([...schedule.daysOfMonth].sort((a, b) => a - b), [1, 15]);
    assert.deepEqual([...schedule.daysOfWeek].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  });

  it("normalizes Sunday 7 to 0", () => {
    const schedule = parseCron("0 0 * * 7");
    assert.deepEqual([...schedule.daysOfWeek], [0]);
  });

  it("marks both day fields as restricted only when both are explicit", () => {
    assert.equal(parseCron("0 0 * * *").dayFieldsRestricted, false);
    assert.equal(parseCron("0 0 1 * *").dayFieldsRestricted, false);
    assert.equal(parseCron("0 0 1 * 1").dayFieldsRestricted, true);
  });

  it("rejects malformed expressions", () => {
    assert.throws(() => parseCron("0 9 * *"), /5 fields/);
    assert.throws(() => parseCron("60 9 * * *"), /out of range/);
    assert.throws(() => parseCron("0 9 * * 9"), /out of range/);
    assert.throws(() => parseCron("0 9 * * */0"), /positive integer/);
    assert.throws(() => parseCron("5-1 9 * * *"), /range is invalid/);
  });
});

describe("nextCronFire", () => {
  it("returns the next matching minute later today", () => {
    const schedule = parseCron("30 14 * * *");
    const from = new Date(2026, 11, 3, 14, 10, 0, 0);
    const next = nextCronFire(schedule, from);
    assert.ok(next);
    assert.equal(next.getHours(), 14);
    assert.equal(next.getMinutes(), 30);
    assert.equal(next.getDate(), 3);
  });

  it("rolls over to the next day when today's slot has passed", () => {
    const schedule = parseCron("30 14 * * *");
    const from = new Date(2026, 11, 3, 15, 0, 0, 0);
    const next = nextCronFire(schedule, from);
    assert.ok(next);
    assert.equal(next.getDate(), 4);
    assert.equal(next.getHours(), 14);
  });

  it("is strictly after the reference time", () => {
    const schedule = parseCron("* * * * *");
    const from = new Date(2026, 11, 3, 10, 0, 0, 0);
    const next = nextCronFire(schedule, from);
    assert.ok(next);
    assert.ok(next.getTime() > from.getTime());
    assert.equal(next.getMinutes(), 1);
  });

  it("returns undefined for an impossible date", () => {
    const schedule = parseCron("0 0 31 2 *");
    assert.equal(nextCronFire(schedule, new Date(2026, 0, 1)), undefined);
  });

  it("honours weekday restrictions", () => {
    // 2026-12-03 is a Thursday; the next Monday is 2026-12-07.
    const schedule = parseCron("0 9 * * 1");
    const next = nextCronFire(schedule, new Date(2026, 11, 3, 10, 0, 0, 0));
    assert.ok(next);
    assert.equal(next.getDate(), 7);
    assert.equal(next.getHours(), 9);
  });
});
