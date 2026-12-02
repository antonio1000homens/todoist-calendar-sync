import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { documentClient } from "../dist/dynamodb-capacity.js";
import { StateRepository } from "../dist/repository.js";

const state = new StateRepository();
const projection = (completedAt = new Date(Date.now() - 60_000).toISOString()) => ({
  profile: "home", taskId: "synthetic-task", eventId: "synthetic-event", completedAt,
});
const row = (p) => ({ ...p, expiresAt: Math.ceil((Date.parse(p.completedAt) + 7 * 24 * 60 * 60_000) / 1000) });

test("matching completion pair is an idempotent no-op", async () => {
  const original = documentClient.send;
  const p = projection();
  let writes = 0;
  documentClient.send = async command => {
    if (command instanceof GetCommand) return { Item: row(p) };
    if (command instanceof TransactWriteCommand) writes++;
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    await state.putCompletedCalendarProjection(p);
    assert.equal(writes, 0);
  } finally { documentClient.send = original; }
});

test("one matching survivor can repair its missing peer without changing its expiry", async () => {
  const original = documentClient.send;
  const p = projection();
  const survivor = row(p);
  let writes;
  documentClient.send = async command => {
    if (command instanceof GetCommand) return command.input.Key.pk.startsWith("COMPLETED_EVENT#")
      ? { Item: survivor } : {};
    if (command instanceof TransactWriteCommand) { writes = command.input.TransactItems; return {}; }
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    await state.putCompletedCalendarProjection(p);
    assert.equal(writes.length, 3);
    const repair = writes.find(item => item.Put?.Item.pk.startsWith("COMPLETED_TASK#")).Put;
    assert.equal(repair.Item.expiresAt, survivor.expiresAt);
    assert.match(repair.ConditionExpression, /attribute_not_exists\(pk\)/);
    const guardedSurvivor = writes.find(item => item.ConditionCheck?.Key.pk.startsWith("COMPLETED_EVENT#")).ConditionCheck;
    assert.match(guardedSurvivor.ConditionExpression, /expiresAt = :expires/);
  } finally { documentClient.send = original; }
});

test("conflicting surviving history stops the write", async () => {
  const original = documentClient.send;
  const p = projection();
  documentClient.send = async command => {
    if (command instanceof GetCommand) return { Item: { ...row(p), taskId: "other-task" } };
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    await assert.rejects(state.putCompletedCalendarProjection(p), /conflicts with immutable/);
  } finally { documentClient.send = original; }
});

test("expired one-sided completion history is not recreated", async () => {
  const original = documentClient.send;
  const p = projection(new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString());
  let writes = 0;
  documentClient.send = async command => {
    if (command instanceof GetCommand) return command.input.Key.pk.startsWith("COMPLETED_EVENT#")
      ? { Item: row(p) } : {};
    if (command instanceof TransactWriteCommand) writes++;
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    await state.putCompletedCalendarProjection(p);
    assert.equal(writes, 0);
  } finally { documentClient.send = original; }
});
