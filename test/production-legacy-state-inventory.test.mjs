import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import { inventoryState } from "../scripts/production-legacy-state-inventory.mjs";

test("legacy state inventory scans read-only and emits aggregate keys without provider IDs", async () => {
  const calls = [];
  const client = {
    async send(command) {
      calls.push(command);
      return {
        Items: [
          { pk: "TASK#antonio#private-task-id", sk: "MAP", profile: "antonio", status: "open" },
          { pk: "REVIEW_CASE#private-case-id", sk: "STATE", profile: "work", status: "needs_review" },
          { pk: "SYNC_CONTROL#home:todoist:private-control-id", sk: "STATE", status: "running" },
          { pk: "UNEXPECTED_PREFIX#private-id", sk: "unknown-sort-key", status: "secret-value" },
        ],
        ScannedCount: 4,
        ConsumedCapacity: { CapacityUnits: 1.5 },
      };
    },
  };

  const report = await inventoryState({ client, tableName: "test-state-table" });

  assert.equal(calls.length, 1);
  assert.ok(calls[0] instanceof ScanCommand);
  assert.equal(calls[0].input.Limit, 25);
  assert.equal(calls[0].input.ConsistentRead, false);
  assert.deepEqual(report.familyByProfile, {
    "antonio.TASK": 1,
    "home.SYNC_CONTROL": 1,
    "unscoped.OTHER": 1,
    "work.REVIEW_CASE": 1,
  });
  assert.deepEqual(report.statusByFamily, {
    "OTHER.other": 1,
    "REVIEW_CASE.needs_review": 1,
    "SYNC_CONTROL.running": 1,
    "TASK.open": 1,
  });
  assert.deepEqual(report.unknownFamilyByProfile, {
    [`unscoped.${createHash("sha256").update("UNEXPECTED_PREFIX").digest("hex").slice(0, 12)}`]: 1,
  });
  assert.equal(report.readCapacityUnits, 1.5);
  assert.equal(report.complete, true);
  assert.equal(JSON.stringify(report).includes("private-control-id"), false);
  assert.equal(JSON.stringify(report).includes("private-case-id"), false);
  assert.equal(JSON.stringify(report).includes("private-task-id"), false);
  assert.equal(JSON.stringify(report).includes("secret-value"), false);
  assert.equal(JSON.stringify(report).includes("UNEXPECTED_PREFIX"), false);
});

test("owner-identified audit and retirement prefixes stay distinct from OTHER", async () => {
  const client = {
    async send() {
      return {
        Items: [
          { pk: "AUDIT#home#private-audit-id", sk: "STATE", status: "open" },
          { pk: "RETIREMENT#antonio#private-retirement-id", sk: "STATE", status: "running" },
          { pk: "RETIREMENT_OPERATION#work#private-operation-id", sk: "STATE", status: "failed" },
          { pk: "RECONCILE_AUDIT#home#private-reconcile-audit-id", sk: "STATE", status: "resolved" },
        ],
        ScannedCount: 4,
      };
    },
  };

  const report = await inventoryState({ client, tableName: "test-state-table" });

  assert.deepEqual(report.familyByProfile, {
    "antonio.RETIREMENT": 1,
    "home.AUDIT": 1,
    "home.RECONCILE_AUDIT": 1,
    "work.RETIREMENT_OPERATION": 1,
  });
  assert.equal(JSON.stringify(report).includes("private-"), false);
});

test("legacy state inventory follows every scan page before declaring completion", async () => {
  const calls = [];
  const cursor = { pk: "TASK#home#private-task-id", sk: "MAP" };
  const client = {
    async send(command) {
      calls.push(command);
      if (calls.length === 1) {
        return {
          Items: [{ pk: "TASK#home#private-task-id", sk: "MAP", profile: "home" }],
          ScannedCount: 1,
          ConsumedCapacity: { CapacityUnits: 0 },
          LastEvaluatedKey: cursor,
        };
      }
      return { Items: [], ScannedCount: 0, ConsumedCapacity: { CapacityUnits: 0 } };
    },
  };

  const report = await inventoryState({ client, tableName: "test-state-table" });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].input.ExclusiveStartKey, cursor);
  assert.equal(report.pages, 2);
  assert.equal(report.scanned, 1);
  assert.deepEqual(report.familyByProfile, { "home.TASK": 1 });
  assert.equal(JSON.stringify(report).includes("private-task-id"), false);
});
