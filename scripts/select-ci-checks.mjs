#!/usr/bin/env node
import { operatorTests } from "./ci-test-suites.mjs";

const files = process.argv.slice(2);
const result = { full: false, unit: false, operator: false, worker: false, sam: false, public: false, e2eSyntax: false };

const buildConfiguration = /^(package\.json$|package-lock\.json$|\.npmrc$|\.nvmrc$|\.node-version$|tsconfig[^/]*\.json$)/;
const sharedTestInput = /^test\/(setup-env\.mjs|helpers\/|support\/)/;
const allSuites = () => Object.assign(result, { full: true, unit: true, operator: true, worker: true, sam: true, public: true, e2eSyntax: true });

for (const file of files) {
  const testFile = /^test\/.*\.test\.mjs$/.test(file);
  if (/^scripts\//.test(file)) result.unit = true;
  if (/^src\//.test(file) || sharedTestInput.test(file) || /^\.github\/workflows\//.test(file)) result.full = true;
  if (testFile) {
    if (operatorTests.has(file)) result.operator = true;
    else result.unit = true;
  } else if (/^test\//.test(file)) result.full = true;

  // Operator tests compile the application and exercise scripts, shared test
  // setup, infrastructure templates, and audit inputs. Their dependencies are
  // deliberately broad because several are loaded dynamically at runtime.
  if (/^(src\/|scripts\/|test\/(setup-env\.mjs|helpers\/|support\/)|\.github\/workflows\/|infrastructure\/|template\.yaml$|samconfig\.toml$|deploy\.sh$)/.test(file)) result.operator = true;
  if (/^cloudflare\/calendar-sync\//.test(file)) result.worker = true;
  if (/^(template\.yaml$|samconfig\.toml$|infrastructure\/|deploy\.sh$|src\/|package(-lock)?\.json$)/.test(file)) result.sam = true;
  if (/^(src\/|scripts\/|README\.md$|\.github\/)/.test(file)) result.public = true;
  if (/^scripts\/production-e2e\.mjs$/.test(file)) result.e2eSyntax = true;

  // Toolchain and dependency configuration can affect every suite and build.
  if (buildConfiguration.test(file)) allSuites();
  if (/^\.github\/workflows\//.test(file)) allSuites();
}

const knownPath = /^(README\.md$|docs\/|src\/|scripts\/|test\/|\.github\/|cloudflare\/calendar-sync\/|package\.json$|package-lock\.json$|tsconfig[^/]*\.json$|template\.yaml$|samconfig\.toml$|infrastructure\/|deploy\.sh$|\.npmrc$|\.nvmrc$|\.node-version$)/;
if (files.some((file) => !knownPath.test(file))) allSuites();

// No diff means the comparison base was unavailable. Run everything to fail safe.
if (files.length === 0) allSuites();
if (result.full) result.unit = true;
for (const [key, value] of Object.entries(result)) console.log(`${key}=${value}`);
