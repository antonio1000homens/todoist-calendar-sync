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
    if (command instanceof GetCommand) return { Item: p };
    if (command instanceof TransactWriteCommand) writes++;
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    await state.putCompletedCalendarProjection(p);
    assert.equal(writes, 0);
  } finally { documentClient.send = original; }
});

test("one matching legacy survivor is upgraded to durable proof while repairing its peer", async () => {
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
    assert.equal(writes.length, 4, "retirement reservation fence joins proof and Calendar-write conditions");
    const repair = writes.find(item => item.Put?.Item.pk.startsWith("COMPLETED_TASK#")).Put;
    assert.equal(repair.Item.expiresAt, undefined);
    assert.match(repair.ConditionExpression, /attribute_not_exists\(pk\)/);
    const upgradedSurvivor = writes.find(item => item.Update?.Key.pk.startsWith("COMPLETED_EVENT#")).Update;
    assert.equal(upgradedSurvivor.UpdateExpression, "REMOVE expiresAt");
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

test("an independently provider-verified occurrence enriches a legacy completion guard by CAS", async () => {
  const original=documentClient.send;
  const completedAt=new Date(Date.now()-8*24*60*60_000).toISOString();
  const occurrenceProjection={...projection(completedAt),recurrenceOwner:"calendar",seriesId:"ical",masterEventId:"master",
    originalStart:"2026-10-01T09:00:00Z",verifyLegacyOccurrence:true};
  const legacy={profile:occurrenceProjection.profile,taskId:occurrenceProjection.taskId,eventId:occurrenceProjection.eventId,completedAt,
    expiresAt:Math.ceil((Date.parse(completedAt)+7*24*60*60_000)/1000)};
  let writes;
  documentClient.send=async command=>{
    if(command instanceof GetCommand)return {Item:legacy};
    if(command instanceof TransactWriteCommand){writes=command.input.TransactItems;return {};}
    throw new Error("Unexpected command "+command.constructor.name);
  };
  try{
    await state.putCompletedCalendarProjection(occurrenceProjection);
    assert.equal(writes.filter(x=>x.Put?.Item.eventId===occurrenceProjection.eventId).length,2);
    assert.ok(writes.filter(x=>x.Put?.Item.eventId===occurrenceProjection.eventId)
      .every(x=>/attribute_not_exists\(seriesId\)/.test(x.Put.ConditionExpression)));
    assert.ok(writes.filter(x=>x.Put?.Item.eventId===occurrenceProjection.eventId)
      .every(x=>x.Put.Item.verifyLegacyOccurrence===undefined&&x.Put.Item.expiresAt===undefined));
  }finally{documentClient.send=original;}
});

test("verified historical occurrence normalizes either legacy owner label out of durable completion markers", async () => {
  const original = documentClient.send;
  const completedAt = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
  const occurrence = { ...projection(completedAt), seriesId: "ical", masterEventId: "master",
    originalStart: "2026-10-01T09:00:00Z", verifyLegacyOccurrence: true };
  const eventRow = { ...occurrence, recurrenceOwner: "todoist", updatedAt: "2026-10-01T10:00:00Z" };
  const taskRow = { ...occurrence, recurrenceOwner: "calendar", updatedAt: "2026-10-01T10:01:00Z" };
  let transaction;
  documentClient.send = async command => {
    if (command instanceof GetCommand) return { Item: command.input.Key.pk.startsWith("COMPLETED_EVENT#") ? eventRow : taskRow };
    if (command instanceof TransactWriteCommand) { transaction = command.input.TransactItems; return {}; }
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    await state.putCompletedCalendarProjection(occurrence);
    const normalized = transaction.filter(item => item.Put?.Item.pk.startsWith("COMPLETED_"));
    assert.equal(normalized.length, 2);
    for (const { Put } of normalized) {
      assert.equal(Put.Item.recurrenceOwner, undefined);
      assert.equal(Put.Item.verifyLegacyOccurrence, undefined);
      const ownerAlias = Object.entries(Put.ExpressionAttributeNames).find(([, field]) => field === "recurrenceOwner")?.[0];
      assert.ok(ownerAlias);
      const ownerValue = `:observed${ownerAlias.slice("#observed".length)}`;
      assert.match(Put.ConditionExpression, new RegExp(`${ownerAlias} = ${ownerValue}`));
      assert.ok(["calendar", "todoist"].includes(Put.ExpressionAttributeValues[ownerValue]));
    }
  } finally { documentClient.send = original; }
});

test("verified occurrence completion normalizes only a partial legacy marker within two seconds", async () => {
  const original=documentClient.send;
  const completedAt=new Date(Date.now()-8*24*60*60_000).toISOString();
  const priorAt=new Date(Date.parse(completedAt)-1500).toISOString();
  const current={...projection(completedAt),recurrenceOwner:"calendar",seriesId:"ical",masterEventId:"master",
    originalStart:"2026-10-01T09:00:00Z",verifyLegacyOccurrence:true};
  const legacy={profile:current.profile,taskId:current.taskId,eventId:current.eventId,completedAt:priorAt};
  let writes;
  documentClient.send=async command=>{
    if(command instanceof GetCommand)return {Item:legacy};
    if(command instanceof TransactWriteCommand){writes=command.input.TransactItems;return {};}
    throw new Error("Unexpected command "+command.constructor.name);
  };
  try{
    await state.putCompletedCalendarProjection(current);
    const replacements=writes.filter(x=>x.Put?.Item.eventId===current.eventId);
    assert.equal(replacements.length,2);
    assert.ok(replacements.every(x=>x.Put.Item.completedAt===completedAt));
    assert.ok(replacements.every(x=>x.Put.ConditionExpression.includes("completedAt = :previous")
      &&x.Put.ExpressionAttributeValues[":previous"]===priorAt));
  }finally{documentClient.send=original;}
});

test("verified occurrence completion rejects a partial legacy marker beyond the skew bound", async () => {
  const original=documentClient.send;
  const completedAt=new Date(Date.now()-8*60_000).toISOString();
  const priorAt=new Date(Date.parse(completedAt)-2001).toISOString();
  const current={...projection(completedAt),recurrenceOwner:"calendar",seriesId:"ical",masterEventId:"master",
    originalStart:"2026-10-01T09:00:00Z",verifyLegacyOccurrence:true};
  const legacy={profile:current.profile,taskId:current.taskId,eventId:current.eventId,completedAt:priorAt};
  documentClient.send=async command=>{
    if(command instanceof GetCommand)return {Item:legacy};
    throw new Error("Unexpected command "+command.constructor.name);
  };
  try{await assert.rejects(state.putCompletedCalendarProjection(current),/conflicts with immutable/);}
  finally{documentClient.send=original;}
});

test("a reopened occurrence proof is replaced only by a later provider-verified completion",async()=>{
  const original=documentClient.send;
  const completedAt=new Date(Date.now()-60_000).toISOString();
  const previous={profile:"home",taskId:"synthetic-task",eventId:"synthetic-event",
    completedAt:new Date(Date.now()-14*24*60*60_000).toISOString(),reopenedAt:new Date(Date.now()-2*24*60*60_000).toISOString(),
    recurrenceOwner:"calendar",seriesId:"ical",masterEventId:"master",originalStart:"2026-10-01T09:00:00Z"};
  const current={...projection(completedAt),recurrenceOwner:"calendar",seriesId:"ical",masterEventId:"master",
    originalStart:previous.originalStart,verifyLegacyOccurrence:true};
  let writes;
  documentClient.send=async command=>{
    if(command instanceof GetCommand)return {Item:previous};
    if(command instanceof TransactWriteCommand){writes=command.input.TransactItems;return {};}
    throw new Error("Unexpected command "+command.constructor.name);
  };
  try{
    await state.putCompletedCalendarProjection(current);
    const replacements=writes.filter(x=>x.Put?.Item.eventId===current.eventId);
    assert.equal(replacements.length,2);
    assert.ok(replacements.every(x=>/reopenedAt = :reopened/.test(x.Put.ConditionExpression)));
    assert.ok(replacements.every(x=>x.Put.Item.completedAt===completedAt&&x.Put.Item.reopenedAt===undefined));
  }finally{documentClient.send=original;}
});

test("a later verified completion replaces matching reopened standalone proof, including one-sided survivors", async () => {
  const original = documentClient.send;
  const previous = projection(new Date(Date.now() - 14 * 24 * 60 * 60_000).toISOString());
  const next = projection(new Date(Date.now() - 60_000).toISOString());
  const priorRows = [
    { ...previous, reopenedAt: new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString() },
    undefined,
  ];
  let writes;
  documentClient.send = async command => {
    if (command instanceof GetCommand) {
      const index = command.input.Key.pk.startsWith("COMPLETED_EVENT#") ? 0 : 1;
      return priorRows[index] ? { Item: priorRows[index] } : {};
    }
    if (command instanceof TransactWriteCommand) { writes = command.input.TransactItems; return {}; }
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    await state.putCompletedCalendarProjection(next);
    const replacements = writes.filter(item => item.Put?.Item.eventId === next.eventId);
    assert.equal(replacements.length, 2);
    assert.equal(replacements.filter(item => /reopenedAt = :reopened/.test(item.Put.ConditionExpression)).length, 1);
    assert.ok(replacements.every(item => item.Put.Item.completedAt === next.completedAt
      && item.Put.Item.expiresAt === undefined));
    for (const item of writes) {
      const op = item.ConditionCheck || item.Put || item.Update;
      const expression = op.ConditionExpression || "";
      const used = new Set([...expression.matchAll(/:[A-Za-z0-9_]+/g)].map(match => match[0]));
      const supplied = Object.keys(op.ExpressionAttributeValues || {});
      assert.deepEqual(supplied.filter(name => !used.has(name)), [], "no unused expression values");
      for (const name of used) assert.ok(supplied.includes(name), `missing expression value ${name}`);
    }
  } finally { documentClient.send = original; }
});

test("a surviving legacy proof can be upgraded after its old TTL date", async () => {
  const original = documentClient.send;
  const p = projection(new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString());
  let writes = 0;
  let transaction;
  documentClient.send = async command => {
    if (command instanceof GetCommand) return command.input.Key.pk.startsWith("COMPLETED_EVENT#")
      ? { Item: row(p) } : {};
    if (command instanceof TransactWriteCommand) { writes++; transaction = command.input.TransactItems; return {}; }
    throw new Error("Unexpected command " + command.constructor.name);
  };
  try {
    await state.putCompletedCalendarProjection(p);
    assert.equal(writes, 1);
    assert.equal(transaction.some(item => item.Update?.UpdateExpression === "REMOVE expiresAt"), true);
  } finally { documentClient.send = original; }
});

test("new proof has no TTL, including when an exact completion is first observed after grace", async () => {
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
    assert.equal(eventPut.Item.expiresAt, undefined);
    const taskPut = writtenItems.find(item => item.Put?.Item.pk.startsWith("COMPLETED_TASK#")).Put;
    assert.equal(taskPut.Item.expiresAt, undefined);

    writes = 0;
    const atBoundary = projection(new Date(Date.now() - grace).toISOString());
    await state.putCompletedCalendarProjection(atBoundary);
    assert.equal(writes, 1);
    const boundaryEvent = writtenItems.find(item => item.Put?.Item.eventId === "synthetic-event").Put;
    assert.equal(boundaryEvent.Item.expiresAt, undefined);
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
    projectId: "synthetic-project", projectCommentId: "synthetic-comment", mappingRevision: 3,
    updatedAt: "2026-09-01T00:00:00.000Z" };
  const completedAt = "2026-09-02T00:00:00.000Z";
  const reservationToken = "synthetic-reservation";
  const persistedSnapshot = JSON.stringify({ eventUpdatedAt: "2026-09-01T00:01:00.000Z",
    taskUpdatedAt: "2026-09-01T00:02:00.000Z", ownerUpdatedAt: "2026-09-01T00:03:00.000Z",
    completedRows: ["2026-09-01T00:01:00.000Z", "2026-09-01T00:02:00.000Z", "2026-09-01T00:03:00.000Z"].map(updatedAt => ({ ...mapping, updatedAt })) });
  let transaction;
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof TransactWriteCommand) transaction = command.input.TransactItems;
    if (command instanceof GetCommand && command.input.Key.pk === "MAPPING_RETIREMENT#synthetic-task")
      return { Item: { token: reservationToken, profile: mapping.profile, taskId: mapping.taskId,
        eventId: mapping.eventId, projectId: mapping.projectId, projectCommentId: mapping.projectCommentId,
        mappingRevision: mapping.mappingRevision, kind: "completed", persistedSnapshot } };
    if (command instanceof GetCommand && command.input.Key.pk.startsWith("COMPLETED_EVENT#"))
      return { Item: { profile: mapping.profile, taskId: mapping.taskId, eventId: mapping.eventId, completedAt } };
    return {};
  });
  assert.equal(await state.retireVerifiedCompletedStandaloneMapping(mapping, completedAt,
    "2026-09-01T12:00:00.000Z", reservationToken), true);
  assert.equal(transaction.length, 14);
  const deletes = transaction.filter(item => item.Delete);
  assert.equal(deletes.length, 6, "three mappings, two optional completion rows, and the reservation");
  const mapDeletes = deletes.filter(item => item.Delete.Key.sk === "MAP");
  for (const item of mapDeletes) {
    assert.match(item.Delete.ConditionExpression, /updatedAt = :updated/);
    const alias = Object.keys(item.Delete.ExpressionAttributeNames).find(key => item.Delete.ExpressionAttributeNames[key] === "seriesId");
    assert.ok(item.Delete.ConditionExpression.includes(`attribute_not_exists(${alias})`));
  }
  assert.deepEqual(mapDeletes.map(item => item.Delete.ExpressionAttributeValues[":updated"]),
    ["2026-09-01T00:01:00.000Z", "2026-09-01T00:02:00.000Z", "2026-09-01T00:03:00.000Z"]);
  for (const item of deletes.filter(item => item.Delete.Key.pk.startsWith("COMPLETED_")))
    assert.match(item.Delete.ConditionExpression, /attribute_not_exists\(pk\)|completedAt = :completed/);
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

test("standalone receipt-time drift is accepted without rewriting durable proof backwards", async t => {
  const p = projection(new Date(Date.now() - 30 * 86400000).toISOString());
  const stored = { ...p, completedAt: new Date(Date.parse(p.completedAt) + 1185).toISOString() };
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof GetCommand) return { Item: stored };
    throw new Error("unexpected write");
  });
  await state.putCompletedCalendarProjection(p);
});

test("standalone new age anchor is conditionally written rather than rejected", async t => {
  const p = projection(new Date(Date.now() - 60000).toISOString());
  const stored = { ...p, completedAt: new Date(Date.now() - 30 * 86400000).toISOString() };
  let transaction;
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof GetCommand) return { Item: stored };
    if (command instanceof TransactWriteCommand) { transaction = command.input.TransactItems; return {}; }
    throw new Error("unexpected command");
  });
  await state.putCompletedCalendarProjection(p);
  const writes = transaction.filter(item => item.Put);
  assert.equal(writes.length, 2);
  for (const { Put } of writes) {
    assert.equal(Put.Item.completedAt, p.completedAt);
    assert.equal(Put.ExpressionAttributeValues[":completed"], stored.completedAt);
    assert.match(Put.ConditionExpression, /attribute_not_exists\(reopenedAt\)/);
  }
});
