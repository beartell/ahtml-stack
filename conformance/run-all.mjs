#!/usr/bin/env node
/**
 * Runs the 10-suite black-box RFC-0001 v0.4 Conformance TCK across ALL 8 DVCR runtimes
 * (Node.js, Go, Java, C#/.NET, Rust, C11, C++20, Python 3) and prints a comparison matrix.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fmtSize(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return 'N/A (JS)';
  const bytes = fs.statSync(filePath).size;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function findBin(candidates) {
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

const javaBin = findBin(['/opt/homebrew/opt/openjdk@21/bin/java', '/usr/bin/java', 'java']);
const dotnetBin = findBin(['/opt/homebrew/bin/dotnet', '/usr/local/share/dotnet/dotnet', 'dotnet']);
const pythonBin = findBin(['/opt/homebrew/bin/python3', '/usr/bin/python3', 'python3']);

const TARGETS = [
  {
    name: 'node',
    label: 'Node.js (Ref)',
    deps: '0 npm pkgs',
    artifact: null,
    runnerArgs: ['--runtime', 'node']
  },
  {
    name: 'go',
    label: 'Go (Static)',
    deps: '0 Go mods',
    artifact: path.join(ROOT_DIR, 'dist/dvcr-go-darwin-arm64'),
    runnerArgs: ['--runtime', 'go', '--bin', path.join(ROOT_DIR, 'dist/dvcr-go-darwin-arm64')]
  },
  {
    name: 'java',
    label: 'Java 21 (VT)',
    deps: '0 Maven JARs',
    artifact: path.join(ROOT_DIR, 'dist/dvcr-java.jar'),
    runnerArgs: ['--runtime', 'java', '--bin', javaBin, '--arg', '-jar', '--arg', path.join(ROOT_DIR, 'dist/dvcr-java.jar')]
  },
  {
    name: 'dotnet',
    label: 'C# (.NET 11)',
    deps: '0 NuGet pkgs',
    artifact: path.join(ROOT_DIR, 'runtimes/dvcr-net/bin/Release/net11.0/dvcr-net.dll'),
    runnerArgs: ['--runtime', 'dotnet', '--bin', dotnetBin, '--arg', path.join(ROOT_DIR, 'runtimes/dvcr-net/bin/Release/net11.0/dvcr-net.dll')]
  },
  {
    name: 'rust',
    label: 'Rust (Pure)',
    deps: '0 crates',
    artifact: path.join(ROOT_DIR, 'dist/dvcr-rs-darwin-arm64'),
    runnerArgs: ['--runtime', 'rust', '--bin', path.join(ROOT_DIR, 'dist/dvcr-rs-darwin-arm64')]
  },
  {
    name: 'c',
    label: 'C11 (libdvcr)',
    deps: '0 ext libs',
    artifact: path.join(ROOT_DIR, 'dist/dvcr-c-darwin-arm64'),
    runnerArgs: ['--runtime', 'c', '--bin', path.join(ROOT_DIR, 'dist/dvcr-c-darwin-arm64')]
  },
  {
    name: 'cpp',
    label: 'C++20 (RAII)',
    deps: '0 ext libs',
    artifact: path.join(ROOT_DIR, 'dist/dvcr-cpp-darwin-arm64'),
    runnerArgs: ['--runtime', 'cpp', '--bin', path.join(ROOT_DIR, 'dist/dvcr-cpp-darwin-arm64')]
  },
  {
    name: 'python',
    label: 'Python 3 (FFI)',
    deps: '0 pip pkgs',
    artifact: path.join(ROOT_DIR, 'dist/libdvcr-darwin-arm64.dylib'),
    runnerArgs: ['--runtime', 'python', '--bin', pythonBin, '--arg', path.join(ROOT_DIR, 'runtimes/dvcr-py/dvcr_gateway.py')]
  }
];

const results = [];
let allOk = true;

console.log('\n==============================================================================');
console.log('  DVCR Multi-Language Conformance Matrix — RFC-0001 v0.4 (10 Black-Box Suites)');
console.log('==============================================================================\n');

for (const t of TARGETS) {
  if (t.artifact && !fs.existsSync(t.artifact)) {
    results.push({ ...t, status: 'MISSING', elapsedMs: 0, size: 'missing' });
    allOk = false;
    continue;
  }

  const start = performance.now();
  const proc = spawnSync(process.execPath, [path.join(ROOT_DIR, 'conformance/runner.mjs'), ...t.runnerArgs], {
    cwd: ROOT_DIR,
    encoding: 'utf8'
  });
  const elapsedMs = Math.round(performance.now() - start);
  const passedMatch = proc.stdout.match(/PASS:\s+(\d+\/\d+)/);
  const ok = proc.status === 0 && Boolean(passedMatch);
  if (!ok) {
    allOk = false;
    process.stderr.write(`\n[FAIL] ${t.label}:\n${proc.stdout}\n${proc.stderr}\n`);
  }
  results.push({
    ...t,
    status: ok ? `PASS (${passedMatch[1]})` : 'FAIL',
    elapsedMs,
    size: fmtSize(t.artifact)
  });
}

console.log('| Runtime          | External Deps | Artifact Size | Conformance TCK | Wall Time |');
console.log('|------------------|---------------|---------------|-----------------|-----------|');
for (const r of results) {
  console.log(
    `| ${r.label.padEnd(16)} | ${r.deps.padEnd(13)} | ${r.size.padEnd(13)} | ${r.status.padEnd(15)} | ${(`${r.elapsedMs} ms`).padStart(9)} |`
  );
}
console.log('');

if (!allOk) {
  process.exit(1);
}
console.log(`ALL ${results.length}/${results.length} DVCR RUNTIMES ARE 100% RFC-0001 v0.4 CONFORMANT!\n`);
