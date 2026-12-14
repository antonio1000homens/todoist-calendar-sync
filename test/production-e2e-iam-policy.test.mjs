import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const template = await readFile(new URL("../infrastructure/github-actions-e2e-access.yaml", import.meta.url), "utf8");

test("production E2E can enqueue reconciliation without receiving or deleting queue messages", () => {
  const start = template.indexOf("          - Sid: EnqueueProductionReconciliation");
  const next = template.indexOf("\n          - Sid:", start + 1);
  const statement = start < 0 ? undefined : template.slice(start, next < 0 ? undefined : next);
  assert.ok(statement, "a dedicated E2E reconciliation enqueue statement is required");
  assert.match(statement, /Action:\s*\n\s*- sqs:SendMessage\s*\n/);
  assert.match(statement, /Resource:\s*\n\s*- !Sub arn:\$\{AWS::Partition\}:sqs:\$\{AWS::Region\}:\$\{AWS::AccountId\}:\$\{ResourceNamePrefix\}-production\.fifo/);
  assert.doesNotMatch(statement, /sqs:(?:ReceiveMessage|DeleteMessage|PurgeQueue)/);
});
