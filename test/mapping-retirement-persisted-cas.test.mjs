import test from "node:test";
import assert from "node:assert/strict";
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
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
    if (command instanceof TransactWriteCommand) { validateTransaction(command.input.TransactItems); transactions.push(command.input.TransactItems); return {}; }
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

test("expired retirement accepts absent legacy comment metadata and fences that absence through deletion", async t => {
  const { projectCommentId: _commentId, mappingRevision: _revision, ...legacyMapping } = mapping;
  const currentRows = keys.map((_, index) => ({ ...legacyMapping, updatedAt: rows[index].updatedAt }));
  let reservation;
  const transactions = [];
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof GetCommand) {
      const index = keys.findIndex(key => key.pk === command.input.Key.pk && key.sk === command.input.Key.sk);
      if (index >= 0) return { Item: currentRows[index] };
      if (command.input.Key.pk === `MAPPING_RETIREMENT#${legacyMapping.taskId}`) return { Item: reservation };
      return {};
    }
    if (command instanceof TransactWriteCommand) {
      validateTransaction(command.input.TransactItems);
      transactions.push(command.input.TransactItems);
      const lock = command.input.TransactItems.find(item => item.Put?.Item.pk === `MAPPING_RETIREMENT#${legacyMapping.taskId}`);
      if (lock) reservation = lock.Put.Item;
      return {};
    }
    throw new Error(`Unexpected command ${command.constructor.name}`);
  });
  const token = await state.beginMappingRetirement(legacyMapping, { kind: "expired" });
  assert.equal(typeof token, "string");
  const reservationChecks = transactions[0].filter(item => keys.some(key =>
    key.pk === item.ConditionCheck?.Key.pk && key.sk === item.ConditionCheck?.Key.sk));
  assert.equal(reservationChecks.length, 3);
  assert.ok(reservationChecks.every(item =>
    item.ConditionCheck.ConditionExpression.includes("attribute_not_exists(#identity4)")
      && item.ConditionCheck.ConditionExpression.includes("attribute_not_exists(#identity5)")));

  const link = { profile: legacyMapping.profile, owner: "calendar", seriesId: legacyMapping.seriesId,
    masterEventId: legacyMapping.masterEventId, taskId: legacyMapping.taskId, eventId: legacyMapping.eventId,
    updatedAt: legacyMapping.updatedAt };
  assert.equal(await state.retireNaturallyExpiredSeriesMapping(legacyMapping, link, token), true);
  const deletes = transactions.at(-1).filter(item => keys.some(key =>
    key.pk === item.Delete?.Key.pk && key.sk === item.Delete?.Key.sk));
  assert.equal(deletes.length, 3);
  assert.ok(deletes.every(item => item.Delete.ConditionExpression.includes("attribute_not_exists(projectCommentId)")
    && item.Delete.ConditionExpression.includes("attribute_not_exists(mappingRevision)")));
});


// A mocked DynamoDB success alone would not detect the production ValidationException.
// Check the actual emitted expressions, alias bindings and value bindings before
// allowing the synthetic reservation/transaction to succeed.
function validateKey(key) {
  assert.ok(key && typeof key === "object" && !Array.isArray(key), "DynamoDB key must be an object");
  assert.deepEqual(Object.keys(key).sort(), ["pk", "sk"]);
  assert.ok(typeof key.pk === "string" && key.pk.length > 0);
  assert.ok(typeof key.sk === "string" && key.sk.length > 0);
}

function validateTransaction(items) {
  const targets = new Set();
  assert.ok(items.length > 0 && items.length <= 100);
  for (const operation of items) {
    const entries = Object.entries(operation);
    assert.equal(entries.length, 1);
    const [kind, command] = entries[0];
    const key = kind === "Put" ? { pk: command.Item.pk, sk: command.Item.sk } : command.Key;
    validateKey(key);
    const target = JSON.stringify([command.TableName, key.pk, key.sk]);
    assert.ok(!targets.has(target), `Duplicate transaction target: ${target}`);
    targets.add(target);
    validateExpression(command);
  }
}

function validateExpression(command) {
  for (const [field, expression] of Object.entries(command)) {
    if (!field.endsWith("Expression") || typeof expression !== "string") continue;
    for (const alias of expression.match(/#[A-Za-z0-9_]+/g) || []) {
      assert.ok(Object.hasOwn(command.ExpressionAttributeNames || {}, alias), `Unbound name alias: ${alias}`);
    }
    for (const value of expression.match(/:[A-Za-z0-9_]+/g) || []) {
      assert.ok(Object.hasOwn(command.ExpressionAttributeValues || {}, value), `Unbound value: ${value}`);
    }
    const bare = expression.replace(/[#:]\w+/g, "").replace(/\bsize\s*\(/gi, "(");
    assert.doesNotMatch(bare, /\b(token|owner|status|state|name|type|value|data|comment|result|ttl|size|key|count|timestamp|identity|project|source|mode|lock|action|role|user|date)\b/i,
      `Reserved attribute without alias: ${expression}`);
    if (expression.includes("#token")) {
      assert.equal(command.ExpressionAttributeNames["#token"], "token");
      assert.equal(typeof command.ExpressionAttributeValues[":token"], "string");
    }
  }
}

for (const kind of ["completed", "orphan", "series"]) {
  test(`${kind} retirement validates generated expressions and recovers from a stale reservation`, async t => {
    const { seriesId, masterEventId, ...standalone } = mapping;
    const m = kind === "series" ? mapping : standalone;
    const completedAt = "2026-09-17T08:00:00.000Z";
    const firstAbsentAt = "2026-09-18T08:00:00.000Z";
    const calendarVersion = "synthetic-etag";
    const proof = { profile: m.profile, taskId: m.taskId, eventId: m.eventId, completedAt };
    const certificate = { profile: m.profile, seriesId, masterEventId,
      terminalEventId: m.eventId, terminalCompletedAt: completedAt };
    const intent = kind === "orphan" ? { kind, firstAbsentAt, calendarVersion } : { kind, completedAt };
    let reservation, candidate;
    const transactions = [];
    const releases = [];
    let denyFinal = false;
    const race = () => {
      const error = new Error("synthetic conditional race");
      error.name = "TransactionCanceledException";
      error.CancellationReasons = [{ Code: "ConditionalCheckFailed" }];
      return error;
    };
    t.mock.method(documentClient, "send", async command => {
      const input = command.input;
      if (command instanceof GetCommand) {
        const index = keys.findIndex(key => key.pk === input.Key.pk && key.sk === input.Key.sk);
        if (index >= 0) return { Item: { ...m, updatedAt: rows[index].updatedAt } };
        if (input.Key.pk.startsWith("MAPPING_RETIREMENT#")) return { Item: reservation };
        if (input.Key.pk.startsWith("ORPHAN_RETIRE#")) return { Item: candidate };
        if (kind === "completed" && input.Key.pk.startsWith("COMPLETED_")) return { Item: proof };
        return {};
      }
      if (command instanceof PutCommand) {
        validateExpression(input);
        assert.ok(input.Item.pk.startsWith("ORPHAN_RETIRE#"));
        candidate = input.Item;
        return {};
      }
      if (command instanceof DeleteCommand) {
        validateKey(input.Key);
        validateExpression(input);
        assert.equal(input.ConditionExpression, "#token = :token");
        releases.push(input);
        if (reservation?.token !== input.ExpressionAttributeValues[":token"]) {
          const error = new Error("not the reservation owner");
          error.name = "ConditionalCheckFailedException";
          throw error;
        }
        reservation = undefined;
        return {};
      }
      if (command instanceof TransactWriteCommand) {
        validateTransaction(input.TransactItems);
        transactions.push(input.TransactItems);
        const put = input.TransactItems.find(item => item.Put?.Item.pk.startsWith("MAPPING_RETIREMENT#"))?.Put;
        if (put) {
          assert.equal(put.ConditionExpression, "attribute_not_exists(pk) OR leaseUntilMs < :now");
          if (reservation && reservation.leaseUntilMs >= put.ExpressionAttributeValues[":now"]) throw race();
          reservation = put.Item;
          return {};
        }
        const release = input.TransactItems.find(item => item.Delete?.Key.pk.startsWith("MAPPING_RETIREMENT#"))?.Delete;
        assert.ok(release);
        assert.match(release.ConditionExpression, /^#token = :token AND profile = :profile AND eventId = :event/);
        assert.equal(release.ExpressionAttributeNames["#token"], "token");
        assert.equal(release.ExpressionAttributeValues[":token"], reservation.token);
        if (denyFinal) throw race();
        reservation = undefined;
        return {};
      }
      throw new Error(`Unexpected command ${command.constructor.name}`);
    });

    if (kind === "orphan") await state.recordOrphanRetirementCandidate(m, calendarVersion, firstAbsentAt);
    const finish = token => kind === "completed"
      ? state.retireVerifiedCompletedStandaloneMapping(m, completedAt, undefined, token)
      : kind === "orphan"
        ? state.retireConfirmedOrphanStandaloneMapping(m, firstAbsentAt, calendarVersion, undefined, token)
        : state.retireVerifiedCompletedSeriesMapping({ mapping: m, completedAt, projections: [], certificate, reservationToken: token });

    const oldToken = await state.beginMappingRetirement(m, intent);
    assert.equal(typeof oldToken, "string");
    assert.equal(await state.beginMappingRetirement(m, intent), undefined, "live reservation cannot be stolen");
    // Simulate an interrupted invocation whose reservation remains after the
    // lease expires, including before DynamoDB's asynchronous TTL deletion.
    reservation = { ...reservation, leaseUntilMs: Date.now() - 1 };
    const retryToken = await state.beginMappingRetirement(m, intent);
    assert.equal(typeof retryToken, "string");
    assert.notEqual(retryToken, oldToken);
    await state.endMappingRetirement(m.taskId, oldToken);
    assert.equal(reservation.token, retryToken, "stale cleanup cannot delete the new fence");
    const before = transactions.length;
    assert.equal(await finish(oldToken), false, "stale owner cannot retire");
    assert.equal(transactions.length, before);
    denyFinal = true;
    assert.equal(await finish(retryToken), false, "conditional final failure is a safe deferral");
    await state.endMappingRetirement(m.taskId, retryToken);
    assert.equal(reservation, undefined);
    const finalToken = await state.beginMappingRetirement(m, intent);
    assert.equal(typeof finalToken, "string");
    denyFinal = false;
    assert.equal(await finish(finalToken), true);
    const final = transactions.at(-1);
    const mappingDeletes = final.filter(item => keys.some(key => key.pk === item.Delete?.Key.pk && key.sk === item.Delete?.Key.sk));
    assert.equal(mappingDeletes.length, 3);
    assert.deepEqual(mappingDeletes.map(item => item.Delete.ExpressionAttributeValues[":updated"]), rows.map(row => row.updatedAt));
    await state.endMappingRetirement(m.taskId, finalToken); // already removed atomically
    assert.equal(reservation, undefined);
    assert.equal(await finish(finalToken), false, "completed reservation cannot be replayed");
    assert.equal(releases.length, 3);
  });
}


test("fresh standalone recovery ignores legacy baselines and fences partial or absent mapping indexes", async t => {
  const { seriesId, masterEventId, ...m } = mapping;
  const completedAt = new Date(Date.now() - 30 * 86400000).toISOString();
  const proof = { profile: m.profile, taskId: m.taskId, eventId: m.eventId, completedAt };
  let reservation, currentRows, conflict = false;
  const transactions = [];
  t.mock.method(documentClient, "send", async command => {
    const input = command.input;
    if (command instanceof GetCommand) {
      const i = keys.findIndex(key => key.pk === input.Key.pk && key.sk === input.Key.sk);
      if (i >= 0) return { Item: currentRows[i] };
      if (input.Key.pk.startsWith("COMPLETED_")) return { Item: proof };
      if (input.Key.pk.startsWith("MAPPING_RETIREMENT#")) return { Item: reservation };
      return {};
    }
    if (command instanceof TransactWriteCommand) {
      validateTransaction(input.TransactItems);
      transactions.push(input.TransactItems);
      const lock = input.TransactItems.find(item => item.Put?.Item.pk.startsWith("MAPPING_RETIREMENT#"));
      if (lock) reservation = lock.Put.Item;
      else if (conflict) throw Object.assign(new Error("conditional race"), {
        name: "TransactionCanceledException", CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
      });
      return {};
    }
    throw new Error(`Unexpected command ${command.constructor.name}`);
  });
  for (const partial of [true, false]) {
    reservation = undefined;
    currentRows = partial ? [{ ...m, updatedAt: rows[0].updatedAt }, undefined, undefined]
      : [undefined, undefined, undefined];
    const historicalToken = await state.beginMappingRetirement(m, { kind: "completed", completedAt });
    if (partial) {
      assert.equal(historicalToken, undefined,
        "a partial mapping index cannot be retired from historical proof alone");
    } else {
      assert.equal(typeof historicalToken, "string",
        "provider-verified recovery can fence exact absence without a legacy baseline");
      // The mock does not apply lease-release DeleteCommand writes.
      reservation = undefined;
    }
    const token = await state.beginMappingRetirement(m, { kind: "completed", completedAt, freshTerminal: true });
    assert.equal(typeof token, "string");
    const checks = transactions.at(-1);
    assert.ok(!checks.some(x => x.ConditionCheck?.Key.pk.startsWith("BASELINE#")),
      "retirement reservations do not read or fence legacy baselines");
    assert.equal(await state.retireVerifiedCompletedStandaloneMapping(m, completedAt, undefined, token), false,
      "the caller must explicitly confirm fresh terminal evidence");
    conflict = true;
    assert.equal(await state.retireVerifiedCompletedStandaloneMapping(m, completedAt, undefined, token, true), false);
    conflict = false;
    assert.equal(await state.retireVerifiedCompletedStandaloneMapping(m, completedAt, undefined, token, true), true);
    const final = transactions.at(-1);
    assert.ok(final.some(x => x.ConditionCheck?.Key.pk.startsWith("MAPPING_RETIREMENT#")),
      "the fence remains through provider project-comment removal");
    assert.ok(!final.some(x => x.Delete?.Key.pk.startsWith("MAPPING_RETIREMENT#")));
    const mapDeletes = final.filter(x => x.Delete?.Key.sk === "MAP");
    assert.equal(mapDeletes.length, 3);
    assert.equal(mapDeletes.filter(x => x.Delete.ConditionExpression === "attribute_not_exists(pk)").length, partial ? 2 : 3);
    assert.ok(!final.some(x => x.Delete?.Key.pk.startsWith("BASELINE#")),
      "historical baselines remain for the controlled inventory/cutover");
  }
  currentRows = [{ ...m, taskId: "another-owner", updatedAt: rows[0].updatedAt }, undefined, undefined];
  assert.equal(await state.beginMappingRetirement(m, { kind: "completed", completedAt, freshTerminal: true }), undefined);
});

test("fresh-terminal retirement accepts an absent legacy project comment ID only beside its verified current mapping", async t => {
  const m = { profile: "home", taskId: "legacy-standalone-task", eventId: "legacy-standalone-event",
    projectId: "legacy-project", projectCommentId: "current-project-comment", mappingRevision: 13,
    updatedAt: "2026-12-16T23:14:40.758Z" };
  const mapKeys = [
    { pk: `EVENT#${m.profile}#${m.eventId}`, sk: "MAP" },
    { pk: `TASK#${m.profile}#${m.taskId}`, sk: "MAP" },
    { pk: `TASKOWNER#${m.taskId}`, sk: "MAP" },
  ];
  const completedAt = "2026-12-13T16:38:35.491Z";
  let currentRows = [];
  const transactions = [];
  t.mock.method(documentClient, "send", async command => {
    if (command instanceof GetCommand) {
      const index = mapKeys.findIndex(key => key.pk === command.input.Key.pk && key.sk === command.input.Key.sk);
      if (index >= 0) return !currentRows[index] ? {} : { Item: currentRows[index] };
      if (command.input.Key.pk === `COMPLETED_EVENT#${m.profile}#${m.eventId}`) return { Item: {
        profile: m.profile, taskId: m.taskId, eventId: m.eventId, completedAt,
      } };
      return {};
    }
    if (command instanceof TransactWriteCommand) {
      validateTransaction(command.input.TransactItems);
      transactions.push(command.input.TransactItems);
      return {};
    }
    throw new Error(`Unexpected command ${command.constructor.name}`);
  });
  const legacy = { profile: m.profile, taskId: m.taskId, eventId: m.eventId, projectId: m.projectId,
    updatedAt: "2026-10-21T09:15:00.000Z" };
  const cases = [
    { name: "missing comment ID and revision", row: legacy, freshTerminal: true, accepted: true },
    { name: "missing comment ID without fresh provider proof", row: legacy, freshTerminal: false, accepted: false },
    { name: "matching comment ID and older revision", row: { ...legacy, projectCommentId: m.projectCommentId,
      mappingRevision: 8 }, freshTerminal: true, accepted: true },
    { name: "conflicting comment ID", row: { ...legacy, projectCommentId: "foreign-comment" }, freshTerminal: true, accepted: false },
    { name: "newer mapping revision", row: { ...legacy, mappingRevision: 14 }, freshTerminal: true, accepted: false },
  ];
  for (const scenario of cases) {
    currentRows = mapKeys.map(() => ({ ...scenario.row }));
    const before = transactions.length;
    const token = await state.beginMappingRetirement(m, {
      kind: "completed", completedAt, freshTerminal: scenario.freshTerminal,
    });
    assert.equal(typeof token === "string", scenario.accepted,
      `${scenario.name}; token=${String(token)}; rows=${JSON.stringify(currentRows)}; transactions=${transactions.length}`);
    if (scenario.accepted) {
      assert.equal(transactions.length, before + 1, scenario.name);
      const observed = transactions.at(-1).filter(item => mapKeys.some(key =>
        key.pk === item.ConditionCheck?.Key.pk && key.sk === item.ConditionCheck?.Key.sk));
      assert.equal(observed.length, 3, scenario.name);
      if (scenario.row.projectCommentId === undefined) {
        assert.ok(observed.every(item => item.ConditionCheck.ConditionExpression.includes("attribute_not_exists(#observed4)")),
          "the final CAS fences that the legacy row still has no project comment ID");
      }
    } else assert.equal(transactions.length, before, scenario.name);
  }
});
