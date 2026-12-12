import { test } from "node:test";
import assert from "node:assert/strict";
import { earningsWindow } from "../../src/services/vendorEarningsService.js";

const NOW = new Date("2026-12-08T09:00:00Z");
const istMidnight = (isoDate) => new Date(`${isoDate}T00:00:00+05:30`);

test("1W is the last 7 IST days, one bar each, ending now", () => {
  const w = earningsWindow("1W", NOW);
  assert.equal(w.buckets.length, 7);
  assert.deepEqual(w.start, istMidnight("2026-12-02"));
  assert.deepEqual(w.buckets[6].start, istMidnight("2026-12-08"));
  assert.deepEqual(w.end, NOW);
  assert.deepEqual(w.buckets[6].end, NOW);
  assert.deepEqual(w.previousStart, istMidnight("2026-11-25"));
});

test("1M is the last 30 IST days in 5 bars of 6 days", () => {
  const w = earningsWindow("1M", NOW);
  assert.equal(w.buckets.length, 5);
  assert.deepEqual(w.start, istMidnight("2026-11-09"));
  assert.deepEqual(w.buckets[1].start, istMidnight("2026-11-15"));
  assert.deepEqual(w.buckets[4].start, istMidnight("2026-12-03"));
  assert.deepEqual(w.previousStart, istMidnight("2026-10-10"));
});

test("6M and 1Y are calendar months including the current one", () => {
  const six = earningsWindow("6M", NOW);
  assert.equal(six.buckets.length, 6);
  assert.deepEqual(six.start, istMidnight("2026-07-01"));
  assert.deepEqual(six.buckets[5].start, istMidnight("2026-12-01"));
  assert.deepEqual(six.previousStart, istMidnight("2026-01-01"));

  const year = earningsWindow("1Y", NOW);
  assert.equal(year.buckets.length, 12);
  assert.deepEqual(year.start, istMidnight("2026-01-01"));
  assert.deepEqual(year.previousStart, istMidnight("2025-01-01"));
});

test("buckets are contiguous and an unknown period falls back to 1M", () => {
  for (const period of ["1W", "1M", "6M", "1Y"]) {
    const { buckets } = earningsWindow(period, NOW);
    for (let i = 1; i < buckets.length; i++) {
      assert.deepEqual(buckets[i].start, buckets[i - 1].end);
    }
  }
  assert.equal(earningsWindow("5Y", NOW).buckets.length, 5);
});

test("an early-morning IST time stays on the IST day, not the UTC one", () => {
  const w = earningsWindow("1W", new Date("2026-12-07T20:00:00Z"));
  assert.deepEqual(w.buckets[6].start, istMidnight("2026-12-08"));
});
