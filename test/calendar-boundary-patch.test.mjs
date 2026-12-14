import assert from "node:assert/strict";
import test from "node:test";
import { GoogleCalendar } from "../dist/providers.js";
import { CalendarDurationConflictError } from "../dist/reconciliation-diagnostics.js";

function adapter(start, end) {
  const current = { id: "synthetic-event", status: "confirmed", etag: '"version-1"', start, end,
    summary: "Event", extendedProperties: { shared: { unrelated: "keep" } } };
  const calendar = new GoogleCalendar({}, "synthetic-calendar");
  const requests = [];
  calendar.getEvent = async id => { assert.equal(id, current.id); return structuredClone(current); };
  calendar.request = async (path, init) => {
    requests.push({ path, init });
    const patch = JSON.parse(init.body);
    const next = { ...current, ...patch };
    for (const key of ["start", "end"]) {
      next[key] = { ...current[key], ...patch[key] };
      for (const name of Object.keys(next[key])) if (next[key][name] === null) delete next[key][name];
      assert.notEqual(Boolean(next[key].date), Boolean(next[key].dateTime), "exactly one boundary representation");
    }
    return next;
  };
  return { calendar, requests, current };
}

test("all-day to timed PATCH explicitly clears both obsolete date fields", async () => {
  const { calendar, requests } = adapter({ date: "2026-12-18" }, { date: "2026-12-19" });
  const start = { dateTime: "2026-12-18T19:50:00", timeZone: "Europe/London" };
  const end = { dateTime: "2026-12-18T20:20:00", timeZone: "Europe/London" };
  const result = await calendar.upsertEvent({ id: "", start, end }, "synthetic-event");
  const { init } = requests[0];
  assert.equal(init.method, "PATCH");
  assert.equal(init.headers["If-Match"], '"version-1"');
  const body = JSON.parse(init.body);
  assert.deepEqual(body.start, { ...start, date: null });
  assert.deepEqual(body.end, { ...end, date: null });
  assert.deepEqual(result.start, start);
  assert.deepEqual(result.end, end);
  assert.equal(result.extendedProperties.shared.unrelated, "keep");
});

test("timed to all-day PATCH clears obsolete dateTime fields", async () => {
  const { calendar, requests } = adapter({ dateTime: "2026-12-18T19:50:00Z" }, { dateTime: "2026-12-18T20:20:00Z" });
  const start = { date: "2026-12-18" }, end = { date: "2026-12-19" };
  const result = await calendar.upsertEvent({ id: "", start, end }, "synthetic-event");
  const body = JSON.parse(requests[0].init.body);
  assert.deepEqual(body.start, { ...start, dateTime: null });
  assert.deepEqual(body.end, { ...end, dateTime: null });
  assert.deepEqual(result.start, start);
  assert.deepEqual(result.end, end);
});

test("metadata-only PATCH does not add start/end, unchanged all-day type needs no null fields", async () => {
  const { calendar, requests } = adapter({ date: "2026-12-18" }, { date: "2026-12-26" });
  await calendar.upsertEvent({ id: "", summary: "Edited" }, "synthetic-event");
  const metadata = JSON.parse(requests[0].init.body);
  assert.equal(metadata.start, undefined);
  assert.equal(metadata.end, undefined);
  const start = { date: "2026-12-19" }, end = { date: "2026-12-27" };
  await calendar.upsertEvent({ id: "", start, end }, "synthetic-event");
  const body = JSON.parse(requests[1].init.body);
  assert.deepEqual(body.start, start);
  assert.deepEqual(body.end, end);
});

test("multi-day all-day to short timed appointment is blocked before provider mutation", async () => {
  const { calendar, requests } = adapter({ date: "2026-12-18" }, { date: "2026-12-26" });
  await assert.rejects(calendar.upsertEvent({ id: "",
    start: { dateTime: "2026-12-18T19:50:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-12-18T20:20:00", timeZone: "Europe/London" },
  }, "synthetic-event"), CalendarDurationConflictError);
  assert.equal(requests.length, 0);
});
