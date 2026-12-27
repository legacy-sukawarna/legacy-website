import assert from "node:assert/strict";
import test from "node:test";
import { formatLocalizedDate } from "../lib/localized-date.ts";

test("formatLocalizedDate pins formatting to Asia/Jakarta across UTC day boundaries", () => {
  const utcLateEvening = "2026-12-26T20:00:00.000Z";
  assert.equal(formatLocalizedDate(utcLateEvening, "en", "short"), "Dec 27, 2026");
  assert.equal(formatLocalizedDate(utcLateEvening, "en", "long"), "December 27, 2026");
  assert.equal(formatLocalizedDate(utcLateEvening, "id", "short"), "27 Des 2026");
  assert.equal(formatLocalizedDate(utcLateEvening, "id", "long"), "27 Desember 2026");
});

test("formatLocalizedDate returns null for invalid dates", () => {
  assert.equal(formatLocalizedDate("", "en"), null);
  assert.equal(formatLocalizedDate("not-a-date", "id"), null);
});
