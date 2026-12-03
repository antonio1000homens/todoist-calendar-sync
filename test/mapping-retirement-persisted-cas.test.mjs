import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { documentClient } from "../dist/dynamodb-capacity.js";
import { StateRepository } from "../dist/repository.js";

const state = new StateRepository();
const mapping = {
  profile: "home", taskId: "synthetic-retirement-task", eventId: "synthetic-retirement-event",
  projectId: "synthetic-project", projectCommentId: "synthetic-comment", mappingRevision: 3,
  updatedAt: "2026-12-01T11:00:00.000Z", seriesId: "synthetic-series", masterEventId: "synthetic-master",
};
const keys = [
  { pk: `EVENT#${mapping.profile}#${mapping.eventId}`, sk: "MAP" },
  { pk: `TASK#${mapping.profile}#${mapping.taskId}`, sk: "MAP" },
  { pk: `TASKOWNER#${mapping.taskId}`, sk: "MAP" },
];
const rows = [
  { ...mapping, updatedAt: "2026-11-30T10:00:00.000Z" },
  { ...mapping, updatedAt: "2026-11-30T10:01:00.000Z" },
  { ...mapping, updatedAt: "2026-11-30T10:02:00.000Z" },
];

test("reservation binds three independently versioned MAP rows instead of the provider timestamp", async t => {
  const transactions = [];
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof GetCommand) {
      const index = keys.findIndex(key => key.pk === command.input.Key.pk && key.sk === command.input.Key.sk);
      return index >= 0 ? { Item: rows[index] } : {};
    }
    if (command instanceof TransactWriteCommand) { transactions.push(command.input.TransactItems); return {}; }
    throw new Error(`Unexpected command ${command.constructor.name}`);
  });
  const token = await state.beginMappingRetirement(mapping, { kind: "series", completedAt: mapping.updatedAt });
  assert.equal(typeof token, "string");
  const checks = transactions[0].filter(item => keys.some(key => key.pk === item.ConditionCheck?.Key.pk
    && key.sk === item.ConditionCheck?.Key.sk));
  assert.equal(checks.length, 3);
  assert.deepEqual(checks.map(item => item.ConditionCheck.ExpressionAttributeValues[":updated"]),
    rows.map(row => row.updatedAt));
  assert.ok(checks.every(item => item.ConditionCheck.ExpressionAttributeValues[":updated"] !== mapping.updatedAt));
  assert.equal(transactions[0].find(item => item.Put?.Item.pk.startsWith("MAPPING_RETIREMENT#"))
    .Put.Item.mappingRevision, 3);
});

test("conditional-only transaction cancellation defers while unexpected transaction errors propagate", async t => {
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof GetCommand) {
      const index = keys.findIndex(key => key.pk === command.input.Key.pk && key.sk === command.input.Key.sk);
      return index >= 0 ? { Item: rows[index] } : {};
    }
    if (command instanceof TransactWriteCommand) {
      const error = new Error("conditional race");
      error.name = "TransactionCanceledException";
      error.CancellationReasons = [{ Code: "None" }, { Code: "ConditionalCheckFailed" }];
      throw error;
    }
    throw new Error(`Unexpected command ${command.constructor.name}`);
  });
  assert.equal(await state.beginMappingRetirement(mapping, { kind: "series", completedAt: mapping.updatedAt }), undefined);
  documentClient.send.mock.restore();
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof GetCommand) {
      const index = keys.findIndex(key => key.pk === command.input.Key.pk && key.sk === command.input.Key.sk);
      return index >= 0 ? { Item: rows[index] } : {};
    }
    if (command instanceof TransactWriteCommand) {
      const error = new Error("capacity"); error.name = "ProvisionedThroughputExceededException"; throw error;
    }
    throw new Error(`Unexpected command ${command.constructor.name}`);
  });
  await assert.rejects(state.beginMappingRetirement(mapping, { kind: "series", completedAt: mapping.updatedAt }),
    { name: "ProvisionedThroughputExceededException" });
});
