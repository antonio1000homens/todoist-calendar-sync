import test from "node:test";
import assert from "node:assert/strict";
import { DeleteCommand, GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { documentClient } from "../dist/dynamodb-capacity.js";
import { StateRepository } from "../dist/repository.js";

const state = new StateRepository();
const mapping = { profile: "home", taskId: "natural-expiry-task", eventId: "natural-expiry-master",
  projectId: "natural-expiry-project", projectCommentId: "natural-expiry-comment", mappingRevision: 9,
  calendarId: "natural-expiry-calendar", recurrenceOwner: "calendar", recurrenceId: "natural-expiry-master",
  seriesId: "natural-expiry-series", masterEventId: "natural-expiry-master",
  updatedAt: "2026-12-01T10:00:00.000Z" };
const mapKeys = [
  { pk: `EVENT#${mapping.profile}#${mapping.eventId}`, sk: "MAP" },
  { pk: `TASK#${mapping.profile}#${mapping.taskId}`, sk: "MAP" },
  { pk: `TASKOWNER#${mapping.taskId}`, sk: "MAP" },
];
const versions = ["2026-12-01T10:01:00.000Z", "2026-12-01T10:02:00.000Z", "2026-12-01T10:03:00.000Z"];
const link = { profile: "home", owner: "calendar", taskId: mapping.taskId, eventId: mapping.eventId,
  seriesId: mapping.seriesId, masterEventId: mapping.masterEventId, updatedAt: "2026-12-01T10:04:00.000Z" };

test("natural expiry retires only exact map indexes and recurrence link under the held reservation", async t => {
  let reservation;
  const transactions = [];
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof GetCommand) {
      const key = command.input.Key;
      const index = mapKeys.findIndex(candidate => candidate.pk === key.pk && candidate.sk === key.sk);
      if (index >= 0) return { Item: { ...mapping, updatedAt: versions[index] } };
      if (key.pk === `RECURRENCE#${mapping.profile}#${mapping.seriesId}`) return { Item: link };
      if (key.pk === `MAPPING_RETIREMENT#${mapping.taskId}`) return reservation ? { Item: reservation } : {};
      return {};
    }
    if (command instanceof TransactWriteCommand) {
      const items = command.input.TransactItems;
      validateTransaction(items);
      transactions.push(items);
      const reserve = items.find(item => item.Put?.Item.pk === `MAPPING_RETIREMENT#${mapping.taskId}`);
      if (reserve) { reservation = reserve.Put.Item; return {}; }
      const deletes = items.filter(item => item.Delete);
      assert.equal(deletes.filter(item => mapKeys.some(key => key.pk === item.Delete.Key.pk && key.sk === item.Delete.Key.sk)).length, 3);
      for (const [index, key] of mapKeys.entries()) {
        const deletion = deletes.find(item => item.Delete.Key.pk === key.pk).Delete;
        assert.match(deletion.ConditionExpression, /updatedAt = :updated/);
        assert.equal(deletion.ExpressionAttributeValues[":updated"], versions[index]);
      }
      assert.ok(deletes.some(item => item.Delete.Key.pk === `RECURRENCE#${mapping.profile}#${mapping.seriesId}`));
      assert.ok(items.some(item => item.ConditionCheck?.Key.pk === `MAPPING_RETIREMENT#${mapping.taskId}`));
      assert.ok(!items.some(item => item.Delete?.Key.pk.startsWith("COMPLETED_")), "completed task retention rows are not deleted");
      return {};
    }
    if (command instanceof DeleteCommand) {
      if (reservation?.token === command.input.ExpressionAttributeValues?.[":token"]) {
        reservation = undefined;
        return {};
      }
      const error = new Error("reservation already consumed");
      error.name = "ConditionalCheckFailedException";
      throw error;
    }
    throw new Error(`Unexpected command ${command.constructor.name}`);
  });

  const token = await state.beginMappingRetirement(mapping, { kind: "expired" });
  assert.equal(typeof token, "string");
  assert.equal(await state.retireNaturallyExpiredSeriesMapping(mapping, link, token), true);
  await state.endMappingRetirement(mapping.taskId, token);
  assert.equal(reservation, undefined);
  assert.equal(transactions.length, 2);
});

function validateTransaction(items) {
  assert.ok(items.length > 0 && items.length <= 100);
  const targets = new Set();
  for (const item of items) {
    const [kind, command] = Object.entries(item)[0];
    assert.equal(Object.keys(item).length, 1);
    const key = kind === "Put" ? { pk: command.Item.pk, sk: command.Item.sk } : command.Key;
    const target = JSON.stringify([command.TableName, key.pk, key.sk]);
    assert.ok(!targets.has(target), `duplicate transaction target ${target}`);
    targets.add(target);
    for (const [field, expression] of Object.entries(command)) {
      if (!field.endsWith("Expression") || typeof expression !== "string") continue;
      for (const alias of expression.match(/#[A-Za-z0-9_]+/g) || [])
        assert.ok(Object.hasOwn(command.ExpressionAttributeNames || {}, alias), `unbound ${alias}`);
      for (const value of expression.match(/:[A-Za-z0-9_]+/g) || [])
        assert.ok(Object.hasOwn(command.ExpressionAttributeValues || {}, value), `unbound ${value}`);
    }
  }
}
