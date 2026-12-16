// PC Check — run the pccheck diagnostic/benchmark tool against a registered lab
// machine over SSH, store results, list/view them, and import results produced
// off the JO-DIAG USB. The tool itself lives in /opt/jojeco-agent/scripts/pccheck
// (git-tracked, bind-mounted read-only) — the SAME files that go on the USB:
//   Windows       -> windows-hardware-diagnostic.ps1 -Json [-Bench], piped over SSH stdin
//   Linux / macOS -> pccheck.py (JoCheck modules), tarred over SSH into a mktemp dir
// Both print one pccheck/1 JSON document.
import express from 'express';
import { spawn } from 'child_process';
import { pipeline } from 'stream';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { authMiddleware } from '../auth.js';
import { MACHINES, SSH_KEY, SSH_OPTS } from '../lib/ssh.js';

const router = express.Router();
const TOOL_DIR = '/opt/jojeco-agent/scripts/pccheck';
const RESULTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'pccheck');
const TIMEOUT_MS = 4 * 60 * 1000;
const STATUSES = ['PASS', 'WARN', 'FAIL', 'INFO', 'ERROR'];
const jobs = {}; // machine -> { state: 'running'|'done'|'error', startedAt, finishedAt, error, resultId }

fs.mkdirSync(RESULTS_DIR, { recursive: true });

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
const safe = (s) => String(s || 'unknown').replace(/[^\w.-]/g, '_').slice(0, 40);

function isPccheckDoc(d) {
  return d && d.schema === 'pccheck/1' && STATUSES.includes(d.overall) && Array.isArray(d.checks) && d.host
    && d.checks.every((c) => c && typeof c === 'object' && STATUSES.includes(c.status));
}

function save(doc, machine, source) {
  const id = `${safe(machine)}-${stamp()}.json`;
  fs.writeFileSync(path.join(RESULTS_DIR, id), JSON.stringify({ ...doc, _machine: machine, _source: source }));
  return id;
}

function runRemote(machine, bench) {
  const m = MACHINES[machine];
  const sshArgs = ['-i', SSH_KEY, ...SSH_OPTS, `${m.user}@${m.ip}`];
  let ssh, tar;
  if (m.os === 'windows') {
    // stdin + scriptblock: no file copy, and no cmd.exe 8191-char limit (verified on S1, default shell cmd)
    const flags = bench ? '-Json -Bench' : '-Json';
    ssh = spawn('ssh', [...sshArgs, `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create([Console]::In.ReadToEnd())) ${flags}"`]);
    // pipeline (not .pipe) + 'error' listeners: ssh can close its stdin before the
    // write finishes (offline/sleeping machine, fast SSH refusal) — an unhandled
    // EPIPE there is an uncaught exception that kills the whole dashboard process.
    pipeline(fs.createReadStream(path.join(TOOL_DIR, 'windows-hardware-diagnostic.ps1')), ssh.stdin, () => {});
  } else {
    ssh = spawn('ssh', [...sshArgs, 'd=$(mktemp -d) && tar -xzf - -C "$d" && python3 "$d/pccheck.py"; rc=$?; rm -rf "$d"; exit $rc']);
    tar = spawn('tar', ['-C', TOOL_DIR, '-cz', '--exclude=results', '--exclude=__pycache__', '.']);
    pipeline(tar.stdout, ssh.stdin, () => {});
    tar.on('error', () => ssh.kill('SIGKILL'));
  }
  ssh.on('error', () => {});
  return new Promise((resolve, reject) => {
    let out = '', err = '';
    const timer = setTimeout(() => { ssh.kill('SIGKILL'); tar?.kill('SIGKILL'); }, TIMEOUT_MS);
    ssh.stdout.on('data', (c) => { out += c; });
    ssh.stderr.on('data', (c) => { err += c; });
    ssh.on('close', (code) => {
      clearTimeout(timer);
      // PowerShell may prepend a BOM / stray lines; the JSON document is the last {...} line
      const line = out.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
      try {
        const doc = JSON.parse(line.replace(/^﻿/, ''));
        if (!isPccheckDoc(doc)) throw new Error('not a pccheck/1 document');
        resolve(doc);
      } catch {
        reject(new Error(`exit ${code}${code === null ? ' (timed out)' : ''}: ${(err || out).trim().slice(-400) || 'no output'}`));
      }
    });
  });
}

router.get('/api/pccheck/machines', authMiddleware, (req, res) => {
  res.json(Object.entries(MACHINES).map(([id, m]) => ({ id, label: m.label, os: m.os, ip: m.ip, job: jobs[id] || null })));
});

router.post('/api/pccheck/run/:machine', authMiddleware, (req, res) => {
  const { machine } = req.params;
  if (!Object.hasOwn(MACHINES, machine)) return res.status(404).json({ error: 'Unknown machine' });
  if (jobs[machine]?.state === 'running') return res.status(409).json({ error: 'Already running' });
  const bench = req.body?.bench === true;
  const job = jobs[machine] = { state: 'running', bench, startedAt: Date.now() };
  runRemote(machine, bench)
    .then((doc) => Object.assign(job, { state: 'done', resultId: save(doc, machine, 'dashboard'), finishedAt: Date.now() }))
    .catch((e) => Object.assign(job, { state: 'error', error: e.message, finishedAt: Date.now() }));
  res.status(202).json({ started: true, job });
});

router.get('/api/pccheck/results', authMiddleware, (req, res) => {
  const rows = [];
  for (const id of fs.readdirSync(RESULTS_DIR).filter((f) => f.endsWith('.json'))) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, id), 'utf8'));
      rows.push({ id, machine: d._machine, source: d._source, hostname: d.host?.hostname, os: d.host?.os,
        method: d.method, overall: d.overall, generated_at: d.generated_at,
        counts: Object.fromEntries(STATUSES.map((s) => [s, d.checks.filter((c) => c.status === s).length])) });
    } catch { /* skip unreadable file */ }
  }
  rows.sort((a, b) => String(b.generated_at).localeCompare(String(a.generated_at)));
  res.json(rows);
});

router.get('/api/pccheck/results/:id', authMiddleware, (req, res) => {
  const { id } = req.params;
  if (!/^[\w.-]+\.json$/.test(id)) return res.status(400).json({ error: 'Bad id' });
  const f = path.join(RESULTS_DIR, id);
  if (!fs.existsSync(f)) return res.status(404).json({ error: 'Not found' });
  res.type('json').send(fs.readFileSync(f, 'utf8'));
});

// Import a results/*.json written by RUN-WINDOWS.cmd / run.sh on the JO-DIAG USB
router.post('/api/pccheck/import', authMiddleware, (req, res) => {
  const doc = req.body;
  if (!isPccheckDoc(doc)) return res.status(400).json({ error: 'Not a pccheck/1 result file' });
  res.json({ id: save(doc, `usb-${safe(doc.host.hostname)}`, 'usb-import') });
});

export default router;
