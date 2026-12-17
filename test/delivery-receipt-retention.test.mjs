import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("delivery receipts expire after one day", async () => {
  const source = await readFile(new URL("../src/repository.ts", import.meta.url), "utf8");
  for (const [start, end] of [
    ["async claimDelivery(", "async isDeliveryCompleted("],
    ["async markDeliveryCompleted(", "async getReconciliationState("],
  ]) {
    const section = source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
    assert.ok(section.includes("DELIVERY#"), start);
    assert.match(section, /expiresAt: ttl\(1\)/, start);
  }
});
