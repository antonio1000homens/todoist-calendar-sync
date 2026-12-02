import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { verifyReuse, requiredSteps, latestCandidate, policyPath } = createRequire(import.meta.url)('../scripts/verify-ci-reuse.cjs');

const sha = ch => ch.repeat(40);
const base = sha('a'), head = sha('b'), master = sha('c'), synthetic = sha('d'), tree = sha('e');
const selection = { full: true, unit: true, operator: false, worker: false, sam: true, public: true, e2e: false };
const pr = { number: 8, merged: true, merged_at: '2026-11-30T10:10:00Z', merge_commit_sha: master,
  base: { ref: 'master', repo: { id: 7 } }, head: { sha: head, ref: 'feature', repo: { id: 7 } } };
const run = { id: 42, run_number: 15, run_attempt: 1, event: 'pull_request', workflow_id: 9, path: '.github/workflows/ci.yml',
  head_sha: head, head_branch: 'feature', repository: { id: 7 }, head_repository: { id: 7 }, status: 'completed',
  conclusion: 'success', updated_at: '2026-11-30T10:09:00Z', pull_requests: [] };
const marker = `CI proof v1 pr=8 base=${base} head=${head} commit=${synthetic} tree=${tree} attempt=1`;
function fixture() {
  const p = structuredClone(pr), r = structuredClone(run);
  const steps = ['Check out source', 'Record checked-out source', marker, ...requiredSteps(selection).filter(s => s !== 'Record checked-out source')]
    .map((name, i) => ({ name, number: i + 1, status: 'completed', conclusion: 'success' }));
  const job = { name: 'test', status: 'completed', conclusion: 'success', steps };
  const tested = { sha: synthetic, commit: { tree: { sha: tree } }, parents: [{ sha: base }, { sha: head }] };
  const f = { p, r, job, tested, changed: 'src/sync.ts\0', associated: [p], runs: [r], fresh: r };
  const api = {
    repos: { listPullRequestsAssociatedWithCommit: async () => f.associated, getCommit: async () => ({ data: f.tested }) },
    pulls: { get: async () => ({ data: f.p }) },
    actions: { getWorkflow: async () => ({ data: { id: 9, path: '.github/workflows/ci.yml' } }),
      listWorkflowRuns: async () => ({ data: { total_count: f.totalCount ?? f.runs.length, workflow_runs: f.runs } }),
      listJobsForWorkflowRunAttempt: async () => [f.job], getWorkflowRun: async () => ({ data: f.fresh }) }
  };
  f.args = { github: { rest: api, paginate: async (method, params) => method(params) },
    context: { repo: { owner: 'o', repo: 'r' }, eventName: 'push', ref: 'refs/heads/master', sha: master, payload: { before: base, forced: false, repository: { id: 7 } } },
    env: { MASTER_TREE: tree, CI_FULL: 'true', CI_UNIT: 'true', CI_OPERATOR: 'false', CI_WORKER: 'false', CI_SAM: 'true', CI_PUBLIC: 'true', CI_E2E: 'false' },
    git: (...args) => args[0] === 'diff' ? f.changed : args[1] === 'HEAD' ? master : tree };
  return f;
}

test('eligible synthetic tree reuses CI despite different PR head, synthetic and master commit SHAs (squash or rebase)', async () => {
  const f = fixture();
  assert.equal((await verifyReuse(f.args)).reusable, true);
  assert.equal((await verifyReuse(f.args)).candidate, 42);
});

const cases = [
  ['different tested tree', f => { f.tested.commit.tree.sha = sha('f'); }],
  ['different marker tree', f => { f.job.steps[2].name = marker.replace(tree, sha('f')); }],
  ['changed base', f => { f.job.steps[2].name = marker.replace(base, sha('f')); }],
  ['wrong synthetic parent', f => { f.tested.parents[0].sha = sha('f'); }],
  ['wrong PR head parent', f => { f.tested.parents[1].sha = sha('f'); }],
  ['missing synthetic lineage', f => { f.tested.parents = []; }],
  ['direct push', f => { f.associated = []; }],
  ['forced push', f => { f.args.context.payload.forced = true; }],
  ['fork', f => { f.p.head.repo.id = 88; }],
  ['untrusted run', f => { f.r.head_repository.id = 88; }],
  ['wrong workflow', f => { f.r.workflow_id = 88; }],
  ['wrong PR association', f => { f.r.pull_requests = [{ number: 99 }]; }],
  ['newer failed run', f => { f.runs.push({ ...f.r, id: 43, run_number: 16, conclusion: 'failure' }); }],
  ['newer incomplete run', f => { f.runs.push({ ...f.r, id: 43, run_number: 16, status: 'in_progress', conclusion: null }); }],
  ['ambiguous latest run', f => { f.runs.push({ ...f.r, id: 43 }); }],
  ['missing runs', f => { f.runs = []; }],
  ['truncated run list', f => { f.totalCount = 101; }],
  ['run updated after merge', f => { f.r.updated_at = '2026-11-30T10:11:00Z'; }],
  ['rerun has stale proof', f => { f.r.run_attempt = 2; }],
  ['candidate changes while verifying', f => { f.fresh = { ...f.r, run_attempt: 2 }; }],
  ['skipped required check', f => { f.job.steps.find(s => s.name === 'Build SAM application').conclusion = 'skipped'; }],
  ['weaker check selection', f => { f.args.env.CI_WORKER = 'true'; }],
  ['weaker operator selection', f => { f.args.env.CI_OPERATOR = 'true'; }],
  ['missing check selection', f => { delete f.args.env.CI_SAM; }],
  ['missing proof', f => { f.job.steps.splice(2, 1); }],
  ['duplicate proof', f => { f.job.steps.push({ ...f.job.steps[2] }); }],
  ['wrong PR number', f => { f.job.steps[2].name = marker.replace('pr=8', 'pr=99'); }],
  ['proof after source execution', f => { f.job.steps[2].number = 999; }],
  ['workflow change', f => { f.changed = '.github/workflows/ci.yml\0'; }],
  ['lockfile change', f => { f.changed = 'package-lock.json\0'; }],
  ['selector change', f => { f.changed = 'scripts/select-ci-checks.mjs\0'; }],
  ['test runner change', f => { f.changed = 'scripts/run-tests.mjs\0'; }],
  ['verifier change', f => { f.changed = 'scripts/verify-ci-reuse.cjs\0'; }],
  ['shared suite classification change', f => { f.changed = 'scripts/ci-test-suites.mjs\0'; }],
  ['non-master', f => { f.args.context.ref = 'refs/heads/other'; }]
];
for (const [label, mutate] of cases) test(`fallback: ${label}`, async () => {
  const f = fixture(); mutate(f); assert.equal((await verifyReuse(f.args)).reusable, false);
});
test('API errors propagate to workflow fallback guard', async () => {
  const f = fixture();
  f.args.github.rest.actions.listWorkflowRuns = async () => { throw new Error('403'); };
  await assert.rejects(verifyReuse(f.args), /403/);
});
test('changed test selection requires targeted test step rather than a generic successful job', () => {
  assert.ok(requiredSteps({ ...selection, full: false }).includes('Build and run changed tests'));
  assert.equal(requiredSteps({ ...selection, unit: false }), null);
});
test('operator-only execution rejects missing or skipped setup and installation steps', async () => {
  const operatorOnly = { ...selection, full: false, unit: false, operator: true, sam: false, public: false };
  const required = requiredSteps(operatorOnly);
  assert.ok(required.includes('Set up Node'));
  assert.ok(required.includes('Install dependencies'));
  assert.ok(required.includes('Run operator and audit tests'));
  for (const stepName of ['Set up Node', 'Install dependencies']) {
    for (const mode of ['missing', 'skipped']) {
      const f = fixture();
      f.args.env.CI_FULL = 'false'; f.args.env.CI_UNIT = 'false'; f.args.env.CI_OPERATOR = 'true';
      f.args.env.CI_SAM = 'false'; f.args.env.CI_PUBLIC = 'false';
      f.job.steps = ['Check out source', 'Record checked-out source', marker,
        ...required.filter(name => name !== 'Record checked-out source')]
        .map((name, i) => ({ name, number: i + 1, status: 'completed', conclusion: 'success' }));
      if (mode === 'missing') f.job.steps = f.job.steps.filter(step => step.name !== stepName);
      else f.job.steps.find(step => step.name === stepName).conclusion = 'skipped';
      assert.equal((await verifyReuse(f.args)).reusable, false, `${stepName} ${mode} must reject reuse`);
    }
  }
});
test('policy files never qualify for reuse', () => {
  for (const path of ['.github/workflows/ci.yml', 'package-lock.json', 'scripts/verify-ci-reuse.cjs', 'scripts/run-tests.mjs', 'scripts/ci-test-suites.mjs', 'scripts/check-public-source.sh', 'template.yaml', '.npmrc', '.nvmrc', '.node-version', 'tsconfig.build.json']) assert.ok(policyPath.test(path));
  assert.equal(policyPath.test('src/sync.ts'), false);
});
