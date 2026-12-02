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

test("new markers keep full millisecond grace and the exact boundary writes nothing", async () => {
  const original = documentClient.send;
  const grace = 7 * 24 * 60 * 60_000;
  let writes = 0;
  let writtenItems;
  documentClient.send = async command => {
    if (command instanceof GetCommand) return {};
    if (command instanceof TransactWriteCommand) { writes++; writtenItems = command.input.TransactItems; return {}; }
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    const justBefore = projection(new Date(Date.now() - grace + 2_000).toISOString());
    await state.putCompletedCalendarProjection(justBefore);
    assert.equal(writes, 1);
    const eventPut = writtenItems.find(item => item.Put?.Item.pk.startsWith("COMPLETED_EVENT#")).Put;
    assert.equal(eventPut.Item.expiresAt, Math.ceil((Date.parse(justBefore.completedAt) + grace) / 1000));

    writes = 0;
    const atBoundary = projection(new Date(Date.now() - grace).toISOString());
    await state.putCompletedCalendarProjection(atBoundary);
    assert.equal(writes, 0);
  } finally { documentClient.send = original; }
});

test("a concurrent matching peer write is accepted after transaction cancellation", async () => {
  const original = documentClient.send;
  const p = projection();
  const survivor = row(p);
  let peer;
  documentClient.send = async command => {
    if (command instanceof GetCommand) return command.input.Key.pk.startsWith("COMPLETED_EVENT#")
      ? { Item: survivor } : { Item: peer };
    if (command instanceof TransactWriteCommand) {
      peer = { ...row(p), pk: "COMPLETED_TASK#home#synthetic-task", sk: "EVENT#synthetic-event" };
      throw Object.assign(new Error("concurrent matching peer"), { name: "TransactionCanceledException" });
    }
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    await state.putCompletedCalendarProjection(p);
    assert.ok(peer);
  } finally { documentClient.send = original; }
});

test("TTL disappearance after a consistent read defers instead of recreating an unverifiable pair", async () => {
  const original = documentClient.send;
  const p = projection();
  let survivor = row(p);
  let transactionWrites = 0;
  let reads = 0;
  documentClient.send = async command => {
    if (command instanceof GetCommand) {
      reads++;
      return command.input.Key.pk.startsWith("COMPLETED_TASK#") && survivor ? { Item: survivor } : {};
    }
    if (command instanceof TransactWriteCommand) {
      transactionWrites++;
      survivor = undefined; // model DynamoDB TTL between the read and transaction
      throw Object.assign(new Error("survivor expired during transaction"), { name: "TransactionCanceledException" });
    }
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    await assert.rejects(state.putCompletedCalendarProjection(p), { name: "TransactionCanceledException" });
    assert.equal(transactionWrites, 1);
    assert.equal(reads, 4, "the cancelled transaction is followed by consistent reads of both exact keys");
  } finally { documentClient.send = original; }
});

test("verified standalone retirement conditionally clears only its exact indexes and optional history rows", async t => {
  const mapping = { profile: "home", taskId: "synthetic-task", eventId: "synthetic-event",
    projectId: "synthetic-project", updatedAt: "2026-09-01T00:00:00.000Z" };
  const completedAt = "2026-09-02T00:00:00.000Z";
  let transaction;
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof TransactWriteCommand) transaction = command.input.TransactItems;
    return {};
  });
  assert.equal(await state.retireVerifiedCompletedStandaloneMapping(mapping, completedAt,
    "2026-09-01T12:00:00.000Z"), true);
  assert.equal(transaction.length, 14);
  const deletes = transaction.filter(item => item.Delete);
  assert.equal(deletes.length, 6, "three mappings, two optional completion rows, and one baseline");
  for (const item of deletes.filter(item => item.Delete.Key.sk === "MAP")) {
    assert.match(item.Delete.ConditionExpression, /updatedAt = :updated/);
    assert.match(item.Delete.ConditionExpression, /attribute_not_exists\(seriesId\)/);
  }
  for (const item of deletes.filter(item => item.Delete.Key.pk.startsWith("COMPLETED_")))
    assert.match(item.Delete.ConditionExpression, /attribute_not_exists\(pk\) OR/);
  assert.ok(transaction.some(item => item.ConditionCheck?.Key.pk === "CALENDAR_WRITE#synthetic-task"));
  assert.ok(transaction.some(item => item.ConditionCheck?.Key.pk === "ERASURE#home"));
  assert.equal(transaction.filter(item => item.ConditionCheck?.Key.pk?.startsWith("TASK#")
    || item.ConditionCheck?.Key.pk?.startsWith("EVENT#")).length, 4, "other profiles must not claim either ID");
});

test("verified completed retirement rejects recurring mappings before transaction", async t => {
  let writes = 0;
  t.mock.method(documentClient, "send", async () => { writes++; return {}; });
  assert.equal(await state.retireVerifiedCompletedStandaloneMapping({
    profile: "home", taskId: "synthetic-task", eventId: "synthetic-event", seriesId: "series",
    updatedAt: "2026-09-01T00:00:00.000Z",
  }, "2026-09-02T00:00:00.000Z"), false);
  assert.equal(writes, 0);
});
