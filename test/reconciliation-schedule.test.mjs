import test from "node:test";
import assert from "node:assert/strict";
import { reconciliationTrigger, dailyReconciliationDue, healthMaintenanceDue } from "../dist/reconciliation-schedule.js";

const mode = at => reconciliationTrigger({ mode: "daily-reconciliation", scheduledAt: at }, Date.parse(at) + 20_000);
test("one daily candidate is accepted in winter and summer", () => {
  assert.equal(mode("2026-12-02T07:00:00Z"), "ignore");
  assert.equal(mode("2026-12-02T08:00:00Z"), "daily");
  assert.equal(mode("2026-07-02T07:00:00Z"), "daily");
  assert.equal(mode("2026-07-02T08:00:00Z"), "ignore");
});
test("clock-change Sundays still select 08:00 UK", () => {
  assert.equal(mode("2026-03-29T07:00:00Z"), "daily");
  assert.equal(mode("2026-03-29T08:00:00Z"), "ignore");
  assert.equal(mode("2026-10-25T07:00:00Z"), "ignore");
  assert.equal(mode("2026-10-25T08:00:00Z"), "daily");
});
test("health ticks are independent and unknown or stale daily input cannot queue runs", () => {
  assert.equal(reconciliationTrigger({mode:"health"}), "health");
  assert.equal(reconciliationTrigger({source:"aws.events"}), "ignore");
  assert.equal(reconciliationTrigger({mode:"daily-reconciliation"}), "ignore");
  assert.equal(reconciliationTrigger({mode:"daily-reconciliation",scheduledAt:"2026-12-02T08:00:00Z"}, Date.parse("2026-12-02T08:16:00Z")), "ignore");
});
test("same-day requests and pending failures are not restarted; prior-day failures are eligible", () => {
  const now = Date.parse("2026-12-02T08:00:00Z");
  assert.equal(dailyReconciliationDue(undefined, now), true);
  assert.equal(dailyReconciliationDue({pending:true,lastFailedAt:"2026-12-01T08:05:00Z"}, now), false);
  assert.equal(dailyReconciliationDue({pending:false,lastFailedAt:"2026-12-01T08:05:00Z"}, now), true);
  assert.equal(dailyReconciliationDue({pending:false,lastRequestedAt:"2026-12-02T00:01:00Z"}, now), false);
});

test("one of three five-minute ticks runs maintenance regardless of schedule phase", () => {
  for (let phase=0; phase<5; phase++) {
    const ticks = [0,5,10].map(offset => new Date(Date.UTC(2026,11,2,8,phase+offset,49)).toISOString());
    assert.equal(ticks.filter(scheduledAt => healthMaintenanceDue({mode:"health",scheduledAt})).length,1);
  }
  assert.equal(healthMaintenanceDue({mode:"health"}),true);
  assert.equal(healthMaintenanceDue({mode:"health",scheduledAt:"invalid"}),true);
});
