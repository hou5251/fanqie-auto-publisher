import test from "node:test";
import assert from "node:assert/strict";
import { computeSchedule, parseLocalDateTime, formatCountdown, formatCN, hashString, MIN_LEAD_MS } from "../lib/schedule.js";

test("schedule assigns one chapter per day at the chosen time", () => {
  const now = new Date(2026, 11, 31, 20, 0, 0).getTime();
  const r = computeSchedule({ startDate: "2027-01-01", startTime: "08:00", count: 3, now });
  assert.equal(r.adjusted, false);
  const ds = r.times.map((t) => { const d = new Date(t); return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()]; });
  assert.deepEqual(ds, [[2027, 1, 1, 8, 0], [2027, 1, 2, 8, 0], [2027, 1, 3, 8, 0]]);
});

test("slots closer than the safety lead roll forward to the next day", () => {
  const now = new Date(2026, 11, 31, 7, 40, 0).getTime(); // 20 min before 08:00
  const r = computeSchedule({ startDate: "2026-12-31", startTime: "08:00", count: 2, now });
  assert.equal(r.adjusted, true);
  assert.equal(r.adjustedDate, "2027-01-01");
  const d = new Date(r.times[0]);
  assert.equal(d.getFullYear(), 2027);
  assert.equal(d.getMonth(), 0);
  assert.equal(d.getDate(), 1);
  // Crossing a year boundary while skipping days must not produce invalid dates.
  const r2 = computeSchedule({ startDate: "2026-12-31", startTime: "08:00", count: 2, now: now + 25 * 60 * 1000 });
  assert.equal(r2.adjusted, true);
  assert.ok(r2.times[0] >= now + 25 * 60 * 1000 + MIN_LEAD_MS);
});

test("invalid date/time is rejected and count must be positive", () => {
  assert.equal(parseLocalDateTime("2026-02-30", "08:00"), null);
  assert.throws(() => computeSchedule({ startDate: "bad", startTime: "08:00", count: 1 }));
  assert.throws(() => computeSchedule({ startDate: "2027-01-01", startTime: "08:00", count: 0 }));
});

test("countdown and Chinese date formatting", () => {
  assert.equal(formatCountdown(0), "00:00");
  assert.equal(formatCountdown(61 * 1000), "01:01");
  assert.equal(formatCountdown(3661 * 1000), "1:01:01");
  const now = new Date(2026, 11, 31, 12, 0, 0).getTime();
  assert.equal(formatCN(new Date(2027, 0, 1, 8, 5, 0).getTime(), now), "2027年1月1日 08:05");
});

test("hashString is stable and sensitive to small changes", () => {
  assert.equal(hashString("第一章正文"), hashString("第一章正文"));
  assert.notEqual(hashString("第一章正文"), hashString("第一章正文。"));
});
