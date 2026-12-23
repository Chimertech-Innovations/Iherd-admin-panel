import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseSchedule } from "../src/lib/notificationSchedule.ts";

const sample = readFileSync(
  new URL("../public/notification-schedule.csv", import.meta.url),
  "utf8",
);
const now = Date.parse("2027-01-01T00:00Z");
const [header, first, second] = sample.trim().split(/\r?\n/);
test("sample schedules IST campaigns with explicit audiences, pending confirmation", async () => {
  const rows = await parseSchedule(sample, now);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].message, "Check feed, water and animal health.");
  assert.equal(rows[0].scheduledAt, "2027-01-15T03:00:00.000Z");
  assert.equal(rows[1].language, "all");
  assert.ok(rows.every((row) => row.action === "schedule" && !row.confirmedProductionSend));
  const reversed = await parseSchedule("\uFEFF" + [header, second, first].join("\r\n"), now);
  assert.equal(reversed[1].requestId, rows[0].requestId);
  assert.match(rows[0].requestId, /^[a-f0-9]{36}$/);
});
test("quoted unicode messages and midnight IST", async () => {
  const [row] = await parseSchedule(
    "name,title,message,language,date,time" + '\n,Title,"வணக்கம்\n""iHerd""",ta,2027-02-01,00:00',
    now,
  );
  assert.equal(row.message, 'வணக்கம்\n"iHerd"');
  assert.equal(row.scheduledAt, "2027-01-31T18:30:00.000Z");
});
test("reject entire upload for duplicates, invalid rows or stale dates", async () => {
  for (const row of [
    first,
    second.replace("all", ""),
    second.replace("all", "xx"),
    second.replace("01-16", "02-29"),
    second.replace("17:00", "24:00"),
    second.replace("2027", "2026"),
    second + ",extra",
    '"unfinished',
  ]) {
    await assert.rejects(parseSchedule([header, first, row].join("\n"), now));
  }
  await assert.rejects(parseSchedule(header, now));
  await assert.rejects(parseSchedule(sample.replace("language", "topic"), now));
});

test("rich campaigns map to the existing campaign payload", async () => {
  const [, row] = await parseSchedule(sample, now);
  assert.equal(row.imageUrl, "https://example.com/cattle.jpg");
  assert.equal(row.targetType, "topic");
  assert.equal(row.topic, "cattle_updates");
  assert.equal(row.soundEnabled, false);
  assert.deepEqual(row.customData, [
    { key: "destination", value: "/cattle-marketplace" },
    { key: "category", value: "cattle" },
  ]);
  for (const bad of [
    sample.replace("https:", "file:"),
    sample.replace("/dashboard", "https://example.com"),
    sample.replace("data.category", "data.route"),
    sample.replace("false", "maybe"),
    sample.replace("cattle_updates", "bad topic"),
  ]) {
    await assert.rejects(parseSchedule(bad, now));
  }
});
