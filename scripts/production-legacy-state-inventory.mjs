#!/usr/bin/env node
/**
 * Rate-limited, read-only inventory of DynamoDB state key families for issue #510.
 * Emits counts only; never emits partition/sort keys or provider identifiers.
 */
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";

const PROFILES = new Set(["antonio", "home", "work"]);
const KNOWN_FAMILIES = new Set([
  "ANNUAL_RECOVERY", "AUDIT", "AUDIT_REF", "BASELINE", "CALENDAR_WRITE", "CALSYNC", "CANONICAL",
  "CIRCUIT", "COMPLETED_EVENT", "COMPLETED_SERIES", "COMPLETED_TASK", "CONFLICT_STATE",
  "CONSOLIDATED_TASK", "DELIVERY", "DELETION_REVIEW", "ERASURE", "ERASURE_CONFIRMATION",
  "ERASURE_OPERATION", "ERASURE_POSTWRITE_CONFIRMATION", "ERASURE_RECOVERY_CONFIRMATION",
  "EVENT", "FLATTEN_REPAIR", "FUTURE_SPLIT", "HISTORICAL_CLEANUP", "MANUAL",
  "MAPPING_RETIREMENT", "ORPHAN_CASE_LOCK", "ORPHAN_DELETE", "ORPHAN_FENCE_MANIFEST",
  "ORPHAN_RETIRE", "RECONCILE", "RECONCILE_AUDIT", "RECONCILE_DIAGNOSTIC", "RECONCILE_OUTCOME", "RECONCILE_RUN",
  "RECURRENCE", "REPAIR", "REPAIR_PREVIEW", "REVIEW_CASE", "REVIEW_CONFLICT", "SYNC",
  "RETIREMENT", "RETIREMENT_OPERATION", "SYNC_CONTROL", "TASK", "TASKOWNER", "TODOIST_COOLDOWN",
  "VERSION", "WATCH", "WATCH_CHANNEL",
]);
const KNOWN_STATUSES = new Set([
  "accepted", "cancelled", "dismissed", "expired", "failed", "needs_review", "open",
  "queued", "resolved", "running", "stale", "succeeded", "terminal",
]);
const TABLE_NAME = process.env.STATE_TABLE_NAME?.trim();
const REGION = process.env.AWS_REGION?.trim() || process.env.AWS_DEFAULT_REGION?.trim();
const PAGE_SIZE = 25;
const READ_CAPACITY_BUDGET_PER_SECOND = 2;
const RESULT_FILE = process.env.LEGACY_STATE_INVENTORY_RESULT_FILE?.trim();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeFamily(pk) {
  const value = typeof pk === "string" ? pk.split("#", 1)[0] : "";
  return KNOWN_FAMILIES.has(value) ? value : "OTHER";
}

function unknownFamilyDigest(pk) {
  // The first partition-key segment identifies the schema family. Hash it so
  // the inventory can distinguish unknown families without emitting raw keys.
  const family = typeof pk === "string" ? pk.split("#", 1)[0] : "non-string";
  return createHash("sha256").update(family).digest("hex").slice(0, 12);
}

function safeProfile(item, pk) {
  if (PROFILES.has(item.profile)) return item.profile;
  const segments = typeof pk === "string" ? pk.split("#") : [];
  const profile = segments[0] === "SYNC_CONTROL" ? segments[1]?.split(":", 1)[0] : segments[1];
  return PROFILES.has(profile) ? profile : "unscoped";
}

function safeStatus(value) {
  return typeof value === "string" && KNOWN_STATUSES.has(value) ? value : "other";
}

function increment(target, key, amount = 1) {
  target[key] = (target[key] || 0) + amount;
}

export async function inventoryState({ client, tableName, onPage = async () => {} }) {
  if (!client || !tableName) throw new Error("DynamoDB client and explicit table name are required");
  const familyByProfile = {};
  const unknownFamilyByProfile = {};
  const statusByFamily = {};
  let exclusiveStartKey;
  let pages = 0;
  let scanned = 0;
  let readCapacityUnits = 0;
  const startedAt = new Date().toISOString();

  do {
    const result = await client.send(new ScanCommand({
      TableName: tableName,
      Limit: PAGE_SIZE,
      ExclusiveStartKey: exclusiveStartKey,
      ProjectionExpression: "pk, sk, profile, #status",
      ExpressionAttributeNames: { "#status": "status" },
      ConsistentRead: false,
      ReturnConsumedCapacity: "TOTAL",
    }));
    pages += 1;
    scanned += result.ScannedCount || 0;
    const pageCapacity = Number(result.ConsumedCapacity?.CapacityUnits || 0);
    readCapacityUnits += pageCapacity;
    for (const item of result.Items || []) {
      const family = safeFamily(item.pk);
      const profile = safeProfile(item, item.pk);
      increment(familyByProfile, `${profile}.${family}`);
      if (family === "OTHER") increment(unknownFamilyByProfile, `${profile}.${unknownFamilyDigest(item.pk)}`);
      increment(statusByFamily, `${family}.${safeStatus(item.status)}`);
    }
    exclusiveStartKey = result.LastEvaluatedKey;
    await onPage({ pages, scanned, pageCapacity, hasMore: Boolean(exclusiveStartKey) });
    if (exclusiveStartKey) {
      await delay(Math.max(250, Math.ceil(pageCapacity * 1000 / READ_CAPACITY_BUDGET_PER_SECOND)));
    }
  } while (exclusiveStartKey);

  return {
    event: "production_legacy_state_inventory",
    mode: "read_only",
    complete: true,
    snapshotConsistency: "eventual_scan_while_workers_may_be_active",
    startedAt,
    finishedAt: new Date().toISOString(),
    tableName,
    pageSize: PAGE_SIZE,
    readCapacityBudgetPerSecond: READ_CAPACITY_BUDGET_PER_SECOND,
    pages,
    scanned,
    readCapacityUnits: Math.round(readCapacityUnits * 10) / 10,
    familyByProfile: Object.fromEntries(Object.entries(familyByProfile).sort(([a], [b]) => a.localeCompare(b))),
    unknownFamilyByProfile: Object.fromEntries(Object.entries(unknownFamilyByProfile).sort(([a], [b]) => a.localeCompare(b))),
    statusByFamily: Object.fromEntries(Object.entries(statusByFamily).sort(([a], [b]) => a.localeCompare(b))),
  };
}

async function main() {
  if (!TABLE_NAME) throw new Error("STATE_TABLE_NAME must be explicitly set (no production default)");
  if (!REGION) throw new Error("AWS_REGION or AWS_DEFAULT_REGION is required");
  const raw = new DynamoDBClient({ region: REGION, maxAttempts: 5, retryMode: "standard" });
  const client = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
  const report = await inventoryState({
    client,
    tableName: TABLE_NAME,
    onPage: ({ pages, scanned, pageCapacity, hasMore }) => {
      console.error(JSON.stringify({
        event: "production_legacy_state_inventory_progress",
        pages,
        scanned,
        pageReadCapacityUnits: Math.round(pageCapacity * 10) / 10,
        hasMore,
      }));
    },
  });
  const json = JSON.stringify(report, null, 2);
  if (RESULT_FILE) await writeFile(RESULT_FILE, `${json}\n`, { encoding: "utf8", flag: "wx" });
  console.log(json);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({
      event: "production_legacy_state_inventory_failed",
      errorName: typeof error?.name === "string" ? error.name : "Error",
    }));
    process.exitCode = 1;
  });
}
