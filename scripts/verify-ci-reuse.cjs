'use strict';

const { execFileSync } = require('node:child_process');
const SHA = /^[a-f0-9]{40}$/;
const proofPattern = /^CI proof v1 pr=(\d+) base=([a-f0-9]{40}) head=([a-f0-9]{40}) commit=([a-f0-9]{40}) tree=([a-f0-9]{40}) attempt=(\d+)$/;
const refuse = reason => ({ reusable: false, reason });
const policyPath = /^(\.github\/|scripts\/(select-ci-checks\.mjs|run-tests\.mjs|verify-ci-reuse\.cjs|ci-test-suites\.mjs)$|scripts\/check-public-source\.sh$|package(-lock)?\.json$|\.npmrc$|\.nvmrc$|\.node-version$|tsconfig.*\.json$|template\.yaml$|samconfig\.toml$|infrastructure\/)/;

function requiredSteps(selection) {
  const { full, unit, operator, worker, sam, public: publicCheck, e2e } = selection;
  if (![full, unit, operator, worker, sam, publicCheck, e2e].every(v => typeof v === 'boolean') || (full && !unit)) return null;
  const names = ['Record checked-out source', 'Select checks for changed files', 'Stable CI result'];
  if (unit || operator || worker || sam) names.push('Set up Node', 'Install dependencies');
  if (full) names.push('Build and test');
  else if (unit) names.push('Build and run changed tests');
  if (operator) names.push('Run operator and audit tests');
  if (worker) names.push('Test Calendar Cloudflare Worker');
  if (sam) names.push('Set up SAM', 'Validate SAM template', 'Build SAM application');
  if (publicCheck) names.push('Check public-source boundary');
  if (e2e) names.push('Validate production E2E harness syntax');
  return names;
}

function verifyJob({ jobs, run, pr, before, masterTree, selection }) {
  if (!Array.isArray(jobs)) return refuse('missing candidate jobs');
  const matches = jobs.filter(job => job.name === 'test');
  if (matches.length !== 1 || matches[0].conclusion !== 'success' || matches[0].status !== 'completed') return refuse('candidate test job not uniquely successful');
  const steps = matches[0].steps;
  if (!Array.isArray(steps)) return refuse('missing candidate steps');
  const required = requiredSteps(selection);
  if (!required || required.some(name => {
    const matching = steps.filter(step => step.name === name);
    return matching.length !== 1 || matching[0].conclusion !== 'success' || matching[0].status !== 'completed';
  })) return refuse('candidate did not execute every selected check');
  const checkout = steps.filter(step => step.name === 'Check out source');
  if (checkout.length !== 1 || checkout[0].conclusion !== 'success') return refuse('missing trusted checkout step');
  const markers = steps.filter(step => step.name.startsWith('CI proof v1 '));
  if (markers.length !== 1 || markers[0].conclusion !== 'success' || markers[0].status !== 'completed') return refuse('missing unique source evidence');
  const proof = proofPattern.exec(markers[0].name);
  if (!proof) return refuse('malformed source evidence');
  const [, number, base, head, commit, tree, attempt] = proof;
  if (number !== String(pr.number) || base !== before || head !== pr.head.sha || tree !== masterTree || attempt !== String(run.run_attempt)) return refuse('source evidence does not match PR, base, tree or attempt');
  const record = steps.find(step => step.name === 'Record checked-out source');
  const select = steps.find(step => step.name === 'Select checks for changed files');
  if (!(checkout[0].number < record.number && record.number < markers[0].number && markers[0].number < select.number)) return refuse('source proof was not recorded before repository checks');
  return { reusable: true, commit, tree };
}

function latestCandidate(runs, pr, repositoryId, workflowId) {
  if (!Array.isArray(runs)) return null;
  const candidates = runs.filter(run => run.event === 'pull_request' && run.workflow_id === workflowId &&
    run.path === '.github/workflows/ci.yml' && run.head_sha === pr.head.sha && run.head_branch === pr.head.ref &&
    run.repository?.id === repositoryId && run.head_repository?.id === repositoryId);
  if (!candidates.length || candidates.some(run => !Number.isSafeInteger(run.run_number))) return null;
  candidates.sort((a, b) => b.run_number - a.run_number);
  const run = candidates[0];
  if (candidates[1]?.run_number === run.run_number || run.status !== 'completed' || run.conclusion !== 'success' ||
      !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || !Number.isSafeInteger(run.id)) return null;
  if (!Number.isFinite(Date.parse(run.updated_at)) || !Number.isFinite(Date.parse(pr.merged_at)) ||
      Date.parse(run.updated_at) > Date.parse(pr.merged_at)) return null;
  // GitHub sometimes returns no pull_requests for historical merged PR runs.
  // If provided, association must agree; otherwise the trusted source marker
  // and synthetic merge parent verification are mandatory.
  if (!Array.isArray(run.pull_requests) || (run.pull_requests.length && !run.pull_requests.some(link => link.number === pr.number))) return null;
  return run;
}

async function verifyReuse({ github, context, env, git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim() }) {
  const { owner, repo } = context.repo;
  const repositoryId = context.payload.repository?.id;
  const before = context.payload.before;
  const current = context.sha;
  const masterTree = env.MASTER_TREE;
  if (context.eventName !== 'push' || context.ref !== 'refs/heads/master' || context.payload.forced !== false ||
      !Number.isSafeInteger(repositoryId) || !SHA.test(before || '') || /^0+$/.test(before) || !SHA.test(current || '') || !SHA.test(masterTree || '')) return refuse('not an eligible master push');
  if (git('rev-parse', 'HEAD') !== current || git('rev-parse', 'HEAD^{tree}') !== masterTree) return refuse('master checkout mismatch');
  const changed = git('diff', '--no-renames', '--name-only', '-z', before, current).split('\0').filter(Boolean);
  if (changed.some(path => policyPath.test(path))) return refuse('CI policy, build inputs or lockfile changed');
  const flags = [env.CI_FULL, env.CI_UNIT, env.CI_OPERATOR, env.CI_WORKER, env.CI_SAM, env.CI_PUBLIC, env.CI_E2E];
  if (flags.some(flag => flag !== 'true' && flag !== 'false')) return refuse('missing master check selection');
  const [full, unit, operator, worker, sam, publicCheck, e2e] = flags.map(flag => flag === 'true');
  const selection = { full, unit, operator, worker, sam, public: publicCheck, e2e };
  const associated = await github.paginate(github.rest.repos.listPullRequestsAssociatedWithCommit, { owner, repo, commit_sha: current, per_page: 100 });
  const merged = associated.filter(pr => pr.merged_at && pr.merge_commit_sha === current);
  if (merged.length !== 1) return refuse('no unique merged PR for master revision');
  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: merged[0].number });
  if (!pr.merged || pr.merge_commit_sha !== current || pr.base?.ref !== 'master' ||
      pr.base?.repo?.id !== repositoryId || pr.head?.repo?.id !== repositoryId ||
      !SHA.test(pr.head?.sha || '') || !pr.head.ref) return refuse('merged PR identity is not trusted');
  const { data: workflow } = await github.rest.actions.getWorkflow({ owner, repo, workflow_id: 'ci.yml' });
  if (workflow.path !== '.github/workflows/ci.yml' || !Number.isSafeInteger(workflow.id)) return refuse('unexpected CI workflow identity');
  // Do not filter on successful/completed runs: a newer failure must defeat older success.
  const { data: listed } = await github.rest.actions.listWorkflowRuns({ owner, repo, workflow_id: workflow.id, event: 'pull_request', head_sha: pr.head.sha, branch: pr.head.ref, per_page: 100 });
  if (!Array.isArray(listed.workflow_runs) || listed.total_count !== listed.workflow_runs.length) return refuse('candidate list incomplete');
  const run = latestCandidate(listed.workflow_runs, pr, repositoryId, workflow.id);
  if (!run) return refuse('no current successful trusted PR CI run');
  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRunAttempt, { owner, repo, run_id: run.id, attempt_number: run.run_attempt, per_page: 100 });
  const proof = verifyJob({ jobs, run, pr, before, masterTree, selection });
  if (!proof.reusable) return proof;
  // Fetch immutable GitHub commit rather than assuming run.head_sha was tested.
  const { data: tested } = await github.rest.repos.getCommit({ owner, repo, ref: proof.commit });
  if (tested.sha !== proof.commit || tested.commit?.tree?.sha !== masterTree || tested.parents?.length !== 2 ||
      tested.parents[0].sha !== before || tested.parents[1].sha !== pr.head.sha) return refuse('synthetic merge commit tree or parents differ');
  // Recheck the candidate attempt after reading evidence to reject concurrent reruns.
  const { data: fresh } = await github.rest.actions.getWorkflowRun({ owner, repo, run_id: run.id });
  if (fresh.id !== run.id || fresh.run_attempt !== run.run_attempt || fresh.status !== 'completed' || fresh.conclusion !== 'success' || fresh.updated_at !== run.updated_at) return refuse('candidate changed during verification');
  return { reusable: true, reason: 'verified exact checked-out merge tree, base, policy and successful selected checks', candidate: run.id, tested_tree: masterTree };
}

module.exports = { verifyReuse, verifyJob, latestCandidate, requiredSteps, policyPath };
