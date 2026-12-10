import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import http from 'http';
import { readdir, readFile } from 'fs/promises';
import https from 'https';
import { execFile } from 'child_process';
import { promisify } from 'util';
import db from './database.js';
import { dockerRequest } from './lib/docker.js';
import { tcpCheck } from './lib/net.js';
import authRoutes from './routes/auth.js';
import dockerRoutes from './routes/docker.js';
import mediaRoutes from './routes/media.js';
import torrentsRoutes from './routes/torrents.js';
import jarvisRoutes from './routes/jarvis.js';
import chaosRoutes from './routes/chaos.js';
import adguardRoutes from './routes/adguard.js';
import kioskRoutes from './routes/kiosk.js';
import controlsRoutes from './routes/controls.js';
import gamingRoutes from './routes/gaming.js';
import acRoutes from './routes/ac.js';
import servicesRoutes from './routes/services.js';
import ripRoutes from './routes/rip.js';
import tdarrRoutes from './routes/tdarr.js';
import aiRoutes from './routes/ai.js';
import alertsRoutes from './routes/alerts.js';
import logsRoutes from './routes/logs.js';
import automationRoutes from './routes/automation.js';
import minecraftRoutes from './routes/minecraft.js';
import resilienceRoutes from './routes/resilience.js';
import toolsRoutes from './routes/tools.js';
import sabRoutes from './routes/sabnzbd.js';
import jobsRoutes from './routes/jobs.js';
import agentStatusRouter from './routes/agent-status.js';
import { triggerJobs } from './lib/state.js';

const execFileAsync = promisify(execFile);

import {
  authMiddleware,
  optionalAuthMiddleware,
  hashPassword,
  INTERNAL_TOKEN,
} from './auth.js';
import { lanOrAuth, sseAuthMiddleware } from './lib/middleware.js';
import { issueTicket } from './lib/streamTickets.js';

const app = express();
const PORT = process.env.PORT || 3001;

// trust proxy disabled — req.ip now reflects actual socket IP, not XFF header
// This prevents the XFF auth bypass where spoofed X-Forwarded-For: 192.168.50.x bypassed lanOrAuth
// lanOrAuth + sseAuthMiddleware live in ./lib/middleware.js (Phase 3 route split)

// Middleware
// CORS allowlist (Phase A 2026-07-06): same-origin /api is the normal path (nginx proxy);
// list covers direct-origin dev/staging access + the public hostname. No wildcard.
const CORS_ORIGINS = (process.env.CORS_ORIGINS ||
  'https://dash.jojeco.ca,http://192.168.50.13:3005,http://192.168.50.13:3007,http://localhost:3005,http://localhost:5173'
).split(',');
app.use(cors({ origin: (origin, cb) => cb(null, !origin || CORS_ORIGINS.includes(origin)), credentials: true }));
app.use(express.json());

// ============================================================================
// AUTH ROUTES — extracted to ./routes/auth.js (Phase 3 route split)
// ============================================================================
app.use(authRoutes);

// ============================================================================
// SERVICE REGISTRY ROUTES — extracted to ./routes/services.js (Phase 4 route split)
// services CRUD + service_metrics + health_checks + JSON import/export + seed
// ============================================================================
app.use(servicesRoutes);

// ============================================================================
// SYSTEM METRICS ROUTES (Netdata proxy)
// Node 18+ built-in fetch is used here — no extra dependency needed.
// ============================================================================

const NETDATA_URL = process.env.NETDATA_URL || 'http://netdata:19999';
// LITELLM_KEY is also used by the AI chat proxy (routes/ai.js has its own copy);
// retained here for the inline ops/fleet LiteLLM health+spend probe.
const LITELLM_KEY = process.env.LITELLM_KEY;  // required — set in server/.env
const LITELLM_ADMIN_KEY = process.env.LITELLM_ADMIN_KEY || LITELLM_KEY;  // needs admin role for /global/spend

async function fetchNetdata(path) {
  const res = await fetch(`${NETDATA_URL}${path}`);
  if (!res.ok) throw new Error(`Netdata responded with ${res.status}`);
  return res.json();
}

// Return the numeric value for a named dimension from a Netdata data row.
// labels: ["time", "dim1", "dim2", ...], data: [timestamp, val1, val2, ...]
function netdataValue(labels, data, name) {
  const idx = labels.indexOf(name);
  return idx > 0 && data ? Math.abs(Number(data[idx])) : 0;
}

app.get('/api/system/metrics', authMiddleware, async (req, res) => {
  try {
    const [cpuData, ramData, diskData, netData] = await Promise.all([
      fetchNetdata('/api/v1/data?chart=system.cpu&after=-2&points=1&format=json'),
      fetchNetdata('/api/v1/data?chart=system.ram&after=-2&points=1&format=json'),
      fetchNetdata('/api/v1/data?chart=disk_space./&after=-2&points=1&format=json'),
      fetchNetdata('/api/v1/data?chart=system.net&after=-2&points=1&format=json'),
    ]);

    // CPU: system.cpu shows only non-idle time; sum all dimensions = total usage
    const cpuRow = cpuData.data?.[0];
    const cpu = cpuRow
      ? Math.min(100, cpuRow.slice(1).reduce((sum, v) => sum + Math.abs(Number(v)), 0))
      : 0;

    // RAM (MB)
    const ramRow = ramData.data?.[0];
    const ramUsed     = netdataValue(ramData.labels, ramRow, 'used');
    const ramFree     = netdataValue(ramData.labels, ramRow, 'free');
    const ramCached   = netdataValue(ramData.labels, ramRow, 'cached');
    const ramBuffers  = netdataValue(ramData.labels, ramRow, 'buffers');
    const ramTotal    = ramUsed + ramFree + ramCached + ramBuffers;

    // Disk (GiB) — root partition
    const diskRow      = diskData.data?.[0];
    const diskUsed     = netdataValue(diskData.labels, diskRow, 'used');
    const diskAvail    = netdataValue(diskData.labels, diskRow, 'avail');
    const diskReserved = netdataValue(diskData.labels, diskRow, 'reserved_for_root');
    const diskTotal    = diskUsed + diskAvail + diskReserved;

    // Network (kbits/s) — Netdata uses negative for sent
    const netRow      = netData.data?.[0];
    const netDownload = netdataValue(netData.labels, netRow, 'received');
    const netUpload   = netdataValue(netData.labels, netRow, 'sent');

    res.json({
      cpu: Math.round(cpu * 10) / 10,
      memory: {
        used:    Math.round(ramUsed),
        total:   Math.round(ramTotal),
        percent: ramTotal > 0 ? Math.round((ramUsed / ramTotal) * 1000) / 10 : 0,
      },
      disk: {
        used:    Math.round(diskUsed * 10) / 10,
        total:   Math.round(diskTotal * 10) / 10,
        percent: diskTotal > 0 ? Math.round((diskUsed / diskTotal) * 1000) / 10 : 0,
      },
      network: {
        download: Math.round(netDownload * 10) / 10,
        upload:   Math.round(netUpload * 10) / 10,
      },
    });
  } catch (error) {
    console.error('Netdata metrics error:', error.message);
    res.status(503).json({ error: 'System metrics unavailable. Is Netdata running?' });
  }
});

app.get('/api/system/history', authMiddleware, async (req, res) => {
  try {
    const points = Math.min(parseInt(req.query.points) || 60, 300);
    const data = await fetchNetdata(
      `/api/v1/data?chart=system.cpu&after=-${points}&points=${points}&format=json`
    );

    const history = (data.data || []).map(row => ({
      timestamp: row[0] * 1000, // Netdata timestamps are seconds; convert to ms
      cpu: Math.round(
        Math.min(100, row.slice(1).reduce((sum, v) => sum + Math.abs(Number(v)), 0)) * 10
      ) / 10,
    }));

    res.json(history);
  } catch (error) {
    console.error('Netdata history error:', error.message);
    res.status(503).json({ error: 'System history unavailable' });
  }
});

// ============================================================================
// MULTI-SERVER METRICS
// ============================================================================

function parsePromValues(text, metric) {
  const results = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('#') || !line.trim()) continue;
    if (!line.startsWith(metric + '{') && !line.startsWith(metric + ' ')) continue;
    const labelStr = line.match(/\{([^}]*)\}/)?.[1] || '';
    const value = parseFloat(line.split(' ').slice(-1)[0]);
    const labels = {};
    for (const m of (labelStr.match(/(\w+)="([^"]*)"/g) || [])) {
      const eq = m.indexOf('='); labels[m.slice(0, eq)] = m.slice(eq + 2, -1);
    }
    results.push({ labels, value });
  }
  return results;
}

async function fetchServer1() {
  try {
    const res = await fetch('http://192.168.50.10:9182/metrics', { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('windows_exporter error');
    const text = await res.text();

    // CPU: use load1-equivalent via processor_utility rate approximation — fall back to WMI load
    const load1 = parsePromValues(text, 'windows_cpu_processor_performance_total')
      .filter(m => m.labels.core !== '_Total' && m.labels.mode === 'privileged').length > 0
      ? null : null;
    // Use idle time approach: sum idle / sum total per core
    const idleVals = parsePromValues(text, 'windows_cpu_time_total').filter(m => m.labels.mode === 'idle');
    const allVals  = parsePromValues(text, 'windows_cpu_time_total');
    const cores    = new Set(idleVals.map(m => m.labels.core)).size || 1;
    const idleSum  = idleVals.reduce((s, m) => s + m.value, 0);
    const totalSum = allVals.reduce((s, m) => s + m.value, 0);
    const cpuPct   = totalSum > 0 ? Math.min(100, Math.round((1 - idleSum / totalSum) * 1000) / 10) : 0;

    // Memory
    const memAvail = parsePromValues(text, 'windows_memory_available_bytes')[0]?.value ?? 0;
    const memLimit = parsePromValues(text, 'windows_memory_commit_limit')[0]?.value ?? 0;
    const memTotal = memLimit;
    const memUsed  = memTotal - memAvail;

    // Disks — dynamic detection, all volumes > 512MB, exclude hidden raw volumes
    const diskSizes = parsePromValues(text, 'windows_logical_disk_size_bytes').filter(m => m.value > 536870912 && isRealMount(m.labels.volume));
    const diskFrees = parsePromValues(text, 'windows_logical_disk_free_bytes');
    const disks = diskSizes.map(s => {
      const freeEntry = diskFrees.find(f => f.labels.volume === s.labels.volume);
      const free = freeEntry?.value ?? 0;
      const used = s.value - free;
      return { drive: s.labels.volume, used: Math.round(used / 1024 / 1024 / 1024 * 10) / 10, total: Math.round(s.value / 1024 / 1024 / 1024 * 10) / 10, percent: Math.round((used / s.value) * 1000) / 10 };
    });

    // CPU + GPU temps from OhmGraphite (port 9101, v0.37.0 running as service)
    const temps = [];
    try {
      const ohmRes = await fetch('http://192.168.50.10:9101/metrics', { signal: AbortSignal.timeout(3000) });
      if (ohmRes.ok) {
        const ohmText = await ohmRes.text();
        const cpuPkg = parsePromValues(ohmText, 'ohm_cpu_celsius').find(m => m.labels.sensor === 'CPU Package');
        if (cpuPkg) temps.push({ type: 'CPU Package', value: Math.round(cpuPkg.value * 10) / 10 });
        const gpuCore = parsePromValues(ohmText, 'ohm_gpunvidia_celsius').find(m => m.labels.sensor === 'GPU Core');
        if (gpuCore) temps.push({ type: 'GPU Core', value: Math.round(gpuCore.value * 10) / 10 });
      }
    } catch {}

    return {
      id: 'server1', name: 'Server 1 (Plex)', host: '192.168.50.10', os: 'Windows 10', online: true, cpu: cpuPct,
      memory: { used: Math.round(memUsed / 1024 / 1024), total: Math.round(memTotal / 1024 / 1024), percent: memTotal > 0 ? Math.round((memUsed / memTotal) * 1000) / 10 : 0 },
      disks,
      disk: disks[0] ?? null,
      temps,
    };
  } catch {
    return { id: 'server1', name: 'Server 1 (Plex)', host: '192.168.50.10', os: 'Windows 10', online: false, temps: [] };
  }
}

async function fetchServer2() {
  try {
    const [cpuData, ramData, diskData] = await Promise.all([
      fetchNetdata('/api/v1/data?chart=system.cpu&after=-2&points=1&format=json'),
      fetchNetdata('/api/v1/data?chart=system.ram&after=-2&points=1&format=json'),
      fetchNetdata('/api/v1/data?chart=disk_space./&after=-2&points=1&format=json'),
    ]);
    const cpuRow = cpuData.data?.[0];
    const cpu = cpuRow ? Math.min(100, Math.round(cpuRow.slice(1).reduce((s, v) => s + Math.abs(Number(v)), 0) * 10) / 10) : 0;
    const ramRow = ramData.data?.[0];
    const ramUsed = netdataValue(ramData.labels, ramRow, 'used');
    const ramFree = netdataValue(ramData.labels, ramRow, 'free');
    const ramCached = netdataValue(ramData.labels, ramRow, 'cached');
    const ramBuffers = netdataValue(ramData.labels, ramRow, 'buffers');
    const ramTotal = ramUsed + ramFree + ramCached + ramBuffers;
    const diskRow = diskData.data?.[0];
    const diskUsed = netdataValue(diskData.labels, diskRow, 'used');
    const diskAvail = netdataValue(diskData.labels, diskRow, 'avail');
    const diskReserved = netdataValue(diskData.labels, diskRow, 'reserved_for_root');
    const diskTotal = diskUsed + diskAvail + diskReserved;
    let temps = [];
    try {
      const zones = await readdir('/sys/class/thermal');
      const thermalZones = zones.filter(z => z.startsWith('thermal_zone'));
      const raw = await Promise.all(thermalZones.map(async z => {
        const [type, temp] = await Promise.all([
          readFile(`/sys/class/thermal/${z}/type`, 'utf8').catch(() => 'unknown'),
          readFile(`/sys/class/thermal/${z}/temp`, 'utf8').catch(() => '0'),
        ]);
        return { type: type.trim(), value: Math.round(parseInt(temp.trim()) / 100) / 10 };
      }));
      temps = raw.filter(t => t.value > 0 && t.value < 120);
    } catch {}
    return {
      id: 'server2', name: 'Server 2 (Docker)', host: '192.168.50.13', os: 'Ubuntu LXC', online: true, cpu,
      memory: { used: Math.round(ramUsed), total: Math.round(ramTotal), percent: ramTotal > 0 ? Math.round((ramUsed / ramTotal) * 1000) / 10 : 0 },
      disk: { used: Math.round(diskUsed * 10) / 10, total: Math.round(diskTotal * 10) / 10, percent: diskTotal > 0 ? Math.round((diskUsed / diskTotal) * 1000) / 10 : 0 },
      temps,
    };
  } catch {
    return { id: 'server2', name: 'Server 2 (Docker)', host: '192.168.50.13', os: 'Ubuntu LXC', online: false, temps: [] };
  }
}

async function fetchServer4() {
  const SSH_OPTS = [
    '-i', '/root/.ssh/jojeco_lab_key',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=6',
    '-o', 'ProxyCommand=ssh -i /root/.ssh/jojeco_lab_key -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=6 -W %h:%p sshuser@192.168.50.10',
  ];
  try {
    const cmd = [
      'cat /proc/loadavg',
      'cat /proc/meminfo',
      'cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null || echo 0',
      'cat /sys/class/thermal/thermal_zone1/temp 2>/dev/null || echo 0',
      'df -B1 /',
    ].join(' && ');
    const { stdout } = await execFileAsync('ssh', [...SSH_OPTS, 'root@192.168.50.14', cmd], { timeout: 10000 });
    const lines = stdout.split('\n');
    const load1 = parseFloat(lines[0]?.split(' ')[0] ?? '0');
    const cpuCores = 4; // i5-6th-gen has 4 cores (6500T)
    const cpu = Math.min(100, Math.round((load1 / cpuCores) * 1000) / 10);
    const memTotal = parseInt(lines.find(l => l.startsWith('MemTotal'))?.match(/(\d+)/)?.[1] ?? '0') * 1024;
    const memAvail = parseInt(lines.find(l => l.startsWith('MemAvailable'))?.match(/(\d+)/)?.[1] ?? '0') * 1024;
    const memUsed = memTotal - memAvail;
    const temps = [];
    const tz0 = parseInt(lines.find(l => /^(\d+)$/.test(l))?.trim() ?? '0');
    if (tz0 > 0 && tz0 < 120000) temps.push({ type: 'CPU', value: Math.round(tz0 / 100) / 10 });
    const dfLine = lines.find(l => /\s+\/$/.test(l) && !l.startsWith('Filesystem'));
    let disk = null;
    if (dfLine) {
      const [, total, used] = dfLine.trim().split(/\s+/);
      const t = parseInt(total), u = parseInt(used);
      if (t > 0) disk = { used: Math.round(u / 1073741824 * 10) / 10, total: Math.round(t / 1073741824 * 10) / 10, percent: Math.round((u / t) * 1000) / 10 };
    }
    return {
      id: 'server4', name: 'Server 4 (Vault)', host: '192.168.50.14', os: 'Proxmox 9', online: true, cpu,
      memory: { used: Math.round(memUsed / 1048576), total: Math.round(memTotal / 1048576), percent: memTotal > 0 ? Math.round((memUsed / memTotal) * 1000) / 10 : 0 },
      disk,
      temps,
    };
  } catch {
    return { id: 'server4', name: 'Server 4 (Vault)', host: '192.168.50.14', os: 'Proxmox 9', online: false, temps: [] };
  }
}

async function fetchServer3() {
  try {
    const res = await fetch('http://192.168.50.12:9100/metrics', { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('node_exporter error');
    const text = await res.text();
    const load1 = parsePromValues(text, 'node_load1')[0]?.value ?? 0;
    const cpuCores = new Set(parsePromValues(text, 'node_cpu_seconds_total').map(m => m.labels.cpu)).size || 1;
    const cpu = Math.min(100, Math.round((load1 / cpuCores) * 1000) / 10);
    const memTotal = parsePromValues(text, 'node_memory_MemTotal_bytes')[0]?.value ?? 0;
    const memAvail = parsePromValues(text, 'node_memory_MemAvailable_bytes')[0]?.value ?? 0;
    const memUsed = memTotal - memAvail;
    const SKIP_FSTYPES = new Set(['cifs', 'smb3', 'nfs', 'nfs4', 'tmpfs', 'devtmpfs', 'squashfs', 'overlay', 'sysfs', 'proc', 'cgroup', 'cgroup2', 'pstore', 'efivarfs']);
    const diskSizeEntries = parsePromValues(text, 'node_filesystem_size_bytes').filter(m => !SKIP_FSTYPES.has(m.labels.fstype) && m.value > 5368709120 && isRealMount(m.labels.mountpoint));
    const diskAvailEntries = parsePromValues(text, 'node_filesystem_avail_bytes');
    const seenSizes = new Set();
    const disks = diskSizeEntries.filter(m => {
      const key = Math.round(m.value / 1e9);
      if (seenSizes.has(key)) return false;
      seenSizes.add(key);
      return true;
    }).map(m => {
      const avail = diskAvailEntries.find(a => a.labels.mountpoint === m.labels.mountpoint && a.labels.device === m.labels.device)?.value ?? 0;
      const used = m.value - avail;
      return { label: m.labels.mountpoint, used: Math.round(used / 1024 / 1024 / 1024 * 10) / 10, total: Math.round(m.value / 1024 / 1024 / 1024 * 10) / 10, percent: Math.round((used / m.value) * 1000) / 10 };
    });
    const coreTemps = parsePromValues(text, 'node_hwmon_temp_celsius').filter(m => m.labels.chip === 'platform_coretemp_0' && m.value > 0 && m.value < 120);
    const pkgTemp = coreTemps.find(m => m.labels.sensor === 'temp1');
    const temps = pkgTemp ? [{ type: 'x86_pkg_temp', value: pkgTemp.value }] : coreTemps.slice(0, 1).map(t => ({ type: 'cpu', value: t.value }));
    return {
      id: 'server3', name: 'Server 3 (Media)', host: '192.168.50.12', os: 'Ubuntu 24.04', online: true, cpu,
      memory: { used: Math.round(memUsed / 1024 / 1024), total: Math.round(memTotal / 1024 / 1024), percent: memTotal > 0 ? Math.round((memUsed / memTotal) * 1000) / 10 : 0 },
      disks,
      disk: disks[0] ?? null,
      temps,
    };
  } catch {
    return { id: 'server3', name: 'Server 3 (Media)', host: '192.168.50.12', os: 'Ubuntu 24.04', online: false, temps: [] };
  }
}

app.get('/api/system/servers', authMiddleware, async (req, res) => {
  const servers = await Promise.all([fetchServer1(), fetchServer2(), fetchServer3(), fetchServer4()]);
  res.json(servers);
});

// ============================================================================
// QBITTORRENT PROXY ROUTES — extracted to ./routes/torrents.js (Phase 3 split)
// ============================================================================
app.use(torrentsRoutes);
app.use(sabRoutes);

// ============================================================================
// DOCKER PROXY ROUTES — extracted to ./routes/docker.js (Phase 3 route split)
// ============================================================================
app.use(dockerRoutes);

// ============================================================================
// MEDIA PROXY ROUTES — extracted to ./routes/media.js (Phase 3 route split)
// ============================================================================
app.use(mediaRoutes);

// ============================================================================
// STANDALONE PROXY ROUTES — extracted to ./routes/{rip,tdarr,ai}.js (Phase 4 split)
// CD rip status, Tdarr status, and the LiteLLM AI chat SSE proxy
// ============================================================================
app.use(ripRoutes);
app.use(tdarrRoutes);
app.use(aiRoutes);

// ============================================================================
// LAB OVERVIEW ROUTES
// ============================================================================

const LAB_MACHINES = [
  { id: 'server1', name: 'Server 1', host: '192.168.50.10', role: 'Plex + Games',    os: 'Windows 10',  always_on: true,  gpu_label: 'GTX 1060' },
  { id: 'server3', name: 'Server 3', host: '192.168.50.12', role: 'LLM Node',        os: 'Ubuntu',      always_on: true,  gpu_label: 'GTX 1060 Max-Q' },
  { id: 'server2', name: 'Server 2', host: '192.168.50.13', role: 'Docker Host',     os: 'Debian LXC',  always_on: true,  gpu_label: null },
  { id: 'server4', name: 'Server 4', host: '192.168.50.14', role: 'Vault + Monitor', os: 'Proxmox 9',   always_on: true,  gpu_label: null },
  { id: 'macmini', name: 'Mac Mini', host: '192.168.50.30', role: 'DNS + Monitor',   os: 'macOS',       always_on: true,  gpu_label: null },
  { id: 'jopc',    name: 'JoPc',     host: '192.168.50.20', role: 'RTX 3080 Ti',     os: 'Windows',     always_on: false, gpu_label: 'RTX 3080 Ti' },
  { id: 'macbook', name: 'MacBook',  host: '192.168.50.40', role: 'M4 (burst)',      os: 'macOS',       always_on: false, gpu_label: null },
];

const SKIP_FS_PATHS = new Set(['/etc/hostname', '/etc/hosts', '/etc/resolv.conf']);
// macOS APFS internal volumes to skip (not user-facing)
const SKIP_FS_PREFIXES = ['/etc/', '/proc/', '/sys/', '/dev/', '/run/', '/System/Volumes/VM', '/System/Volumes/Preboot', '/System/Volumes/Recovery', '/System/Volumes/Hardware', '/System/Volumes/Update', '/private/var/'];
// Windows hidden volume pattern (e.g., HarddiskVolume3)
const WIN_RAW_VOLUME_RE = /^HarddiskVolume\d+$/i;

function isRealMount(path) {
  if (SKIP_FS_PATHS.has(path)) return false;
  if (SKIP_FS_PREFIXES.some(p => path.startsWith(p))) return false;
  if (/\.[a-z]+$/.test(path)) return false; // file path with extension
  if (WIN_RAW_VOLUME_RE.test(path)) return false; // Windows hidden volumes
  return true;
}

function dedupeDisks(fsArray) {
  const seen = new Set();
  return fsArray.filter(d => {
    const key = `${d.size}:${Math.round(d.used / 1e9)}`; // same size+used = same disk shown twice
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Glances 5 moved the REST API from /api/4 to /api/5 (Watchtower upgraded CT100's container 2026-12-06)
const glancesApiVersion = {}; // host -> { v, at }
async function glancesBase(host) {
  const c = glancesApiVersion[host];
  if (!c || (!c.found && Date.now() - c.at > 300000)) {
    const probe = v => fetch(`http://${host}:61208/api/${v}/cpu`, { signal: AbortSignal.timeout(3000) }).then(r => r.ok).catch(() => false);
    const [v4, v5] = await Promise.all([probe('4'), probe('5')]);
    glancesApiVersion[host] = { v: v5 && !v4 ? '5' : '4', found: v4 || v5, at: Date.now() };
  }
  return `http://${host}:61208/api/${glancesApiVersion[host].v}`;
}
// Glances 5 wraps list endpoints (fs, sensors, gpu, processlist) as {"data": [...]}
const glancesUnwrap = j => (j && !Array.isArray(j) && Array.isArray(j.data)) ? j.data : j;

async function fetchLabGlancesDetailed(host) {
  const base = await glancesBase(host);
  const g = (path) => fetch(`${base}${path}`, { signal: AbortSignal.timeout(4000) })
    .then(r => r.ok ? r.json() : null).then(glancesUnwrap).catch(() => null);
  const [cpu, mem, fs, sensors, gpu] = await Promise.all([g('/cpu'), g('/mem'), g('/fs'), g('/sensors'), g('/gpu')]);
  if (!cpu && !mem) throw new Error('offline');

  const rawDisks = (fs ?? []).filter(d => d.size > 5368709120 && isRealMount(d.mnt_point));
  const disks = dedupeDisks(rawDisks).map(d => ({
    label: d.mnt_point,
    used: d.used,
    size: d.size,
    percent: d.percent,
  }));

  // Prefer discrete GPU (NVIDIA/AMD) over integrated Intel
  const allGpus = Array.isArray(gpu) ? gpu : [];
  const discrete = allGpus.find(g => !g.name?.toLowerCase().includes('intel') && !g.name?.toLowerCase().includes('uhd'));
  const gpuEntry = discrete ?? allGpus[0] ?? null;
  const gpuData = gpuEntry ? {
    name: gpuEntry.name || gpuEntry.gpu_id || 'GPU',
    temp: gpuEntry.temperature ?? null,
    utilization: gpuEntry.proc ?? null,
    mem_percent: gpuEntry.mem ?? null,
    nvenc_util: gpuEntry.encoder_proc ?? null,
  } : null;

  // Only include actual temperature sensors (not battery %, fan speed, etc.)
  const TEMP_TYPES = new Set(['temperature_core', 'temperature', 'temperature_alarm']);
  const allTemps = (sensors ?? [])
    .filter(s => TEMP_TYPES.has(s.type) && s.value > 0 && s.value < 105)
    .map(s => s.value);
  const maxTemp = allTemps.length > 0 ? Math.round(Math.max(...allTemps) * 10) / 10 : null;

  return {
    online: true,
    cpu: cpu?.total != null ? Math.round(cpu.total * 10) / 10 : null,
    mem: mem ? { used: mem.used, total: mem.total, percent: mem.percent } : null,
    disks,
    gpu: gpuData,
    temp: maxTemp,
  };
}

async function fetchLabServer1Detailed() {
  // Always prefer OhmGraphite for CPU/GPU temp on S1 (Glances sensors return unreliable ACPI thermalzone values on Windows)
  try {
    const data = await fetchLabGlancesDetailed('192.168.50.10');
    try {
      const ohmRes = await fetch('http://192.168.50.10:9101/metrics', { signal: AbortSignal.timeout(3000) });
      if (ohmRes.ok) {
        const ohmText = await ohmRes.text();
        const cpuPkg = parsePromValues(ohmText, 'ohm_cpu_celsius').find(m => m.labels.sensor === 'CPU Package');
        if (cpuPkg) data.temp = Math.round(cpuPkg.value * 10) / 10;
        const gpuCore = parsePromValues(ohmText, 'ohm_gpunvidia_celsius').find(m => m.labels.sensor === 'GPU Core');
        if (gpuCore && data.gpu) data.gpu.temp = Math.round(gpuCore.value * 10) / 10;
        const nvencSensor = parsePromValues(ohmText, 'ohm_gpunvidia_load_percent').find(m => m.labels.sensor === 'GPU Video Engine');
        if (nvencSensor && data.gpu) data.gpu.nvenc_util = Math.round(nvencSensor.value * 10) / 10;
      }
    } catch {}
    return data;
  } catch {
    // Fall back to windows_exporter with dynamic drive detection
    try {
      const res = await fetch('http://192.168.50.10:9182/metrics', { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error('no metrics');
      const text = await res.text();

      const idleVals = parsePromValues(text, 'windows_cpu_time_total').filter(m => m.labels.mode === 'idle');
      const allVals  = parsePromValues(text, 'windows_cpu_time_total');
      const idleSum  = idleVals.reduce((s, m) => s + m.value, 0);
      const totalSum = allVals.reduce((s, m) => s + m.value, 0);
      const cpuPct   = totalSum > 0 ? Math.min(100, Math.round((1 - idleSum / totalSum) * 1000) / 10) : 0;

      const memAvail = parsePromValues(text, 'windows_memory_available_bytes')[0]?.value ?? 0;
      const memLimit = parsePromValues(text, 'windows_memory_commit_limit')[0]?.value ?? 0;
      const memUsed  = memLimit - memAvail;

      // Dynamic drive detection — all volumes > 512MB, exclude hidden raw volumes
      const diskSizes = parsePromValues(text, 'windows_logical_disk_size_bytes')
        .filter(m => m.value > 536870912 && isRealMount(m.labels.volume));
      const diskFrees = parsePromValues(text, 'windows_logical_disk_free_bytes');
      const disks = diskSizes.map(s => {
        const free = diskFrees.find(f => f.labels.volume === s.labels.volume)?.value ?? 0;
        const used = s.value - free;
        return { label: s.labels.volume, used, size: s.value, percent: Math.round((used / s.value) * 1000) / 10 };
      });

      const thermalVals = parsePromValues(text, 'windows_thermalzone_temperature_celsius');
      const temps = thermalVals.map(t => t.value).filter(t => t > 0 && t < 120);
      const maxTemp = temps.length > 0 ? Math.round(Math.max(...temps) * 10) / 10 : null;

      // GPU + CPU temp from OHM (port 9101) — thermalzone temps are ACPI values (~28°C), not real CPU temps
      let gpuTemp = null;
      let cpuTempOhm = null;
      let nvencUtil = null;
      try {
        const ohmRes = await fetch('http://192.168.50.10:9101/metrics', { signal: AbortSignal.timeout(3000) });
        if (ohmRes.ok) {
          const ohmText = await ohmRes.text();
          const gpuCoreSensor = parsePromValues(ohmText, 'ohm_gpunvidia_celsius').find(m => m.labels.sensor === 'GPU Core');
          if (gpuCoreSensor) gpuTemp = Math.round(gpuCoreSensor.value * 10) / 10;
          const cpuPkg = parsePromValues(ohmText, 'ohm_cpu_celsius').find(m => m.labels.sensor === 'CPU Package');
          if (cpuPkg) cpuTempOhm = Math.round(cpuPkg.value * 10) / 10;
          const nvencSensor = parsePromValues(ohmText, 'ohm_gpunvidia_load_percent').find(m => m.labels.sensor === 'GPU Video Engine');
          if (nvencSensor) nvencUtil = Math.round(nvencSensor.value * 10) / 10;
        }
      } catch {}

      const gpu = gpuTemp !== null ? { name: 'GTX 1060 6GB', temp: gpuTemp, utilization: null, mem_percent: null, nvenc_util: nvencUtil ?? null } : null;
      return { online: true, cpu: cpuPct, mem: { used: memUsed, total: memLimit, percent: memLimit > 0 ? Math.round((memUsed / memLimit) * 1000) / 10 : 0 }, disks, gpu, temp: cpuTempOhm ?? maxTemp };
    } catch {
      return { online: false };
    }
  }
}

async function fetchLabBurstMachine(host) {
  // Online = Ollama responds
  try {
    await fetch(`http://${host}:11434`, { signal: AbortSignal.timeout(2500) });
    // Try Glances for full metrics
    try {
      return await fetchLabGlancesDetailed(host);
    } catch {
      return { online: true, cpu: null, mem: null, disks: [], gpu: null, temp: null };
    }
  } catch {
    return { online: false };
  }
}

const CRITICAL_SERVICES = [
  { id: 'plex',       name: 'Plex',       url: 'http://192.168.50.10:32400/identity' },
  { id: 'adguard',    name: 'AdGuard',    url: 'http://192.168.50.30:3000' },
  { id: 'ollama',     name: 'Ollama',     url: 'http://192.168.50.12:11434' },
  { id: 'prometheus', name: 'Prometheus', url: 'http://192.168.50.13:9090/-/healthy' },
];

async function fetchTailscaleStatus() {
  try {
    const { stdout } = await execFileAsync('ssh', [
      '-i', '/root/.ssh/jojeco_lab_key',
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'ConnectTimeout=4',
      '-o', 'BatchMode=yes',
      'jj@192.168.50.30',
      '/usr/local/bin/tailscale status --json'
    ], { timeout: 6000 });
    const data = JSON.parse(stdout);
    const self = data.Self ?? {};
    const peers = Object.values(data.Peer ?? {});
    const onlinePeers = peers.filter(p => !p.Offline);
    return {
      online: self.Online !== false,
      ip: (self.TailscaleIPs ?? [])[0] ?? null,
      peers: peers.length,
      onlinePeers: onlinePeers.length,
      peerList: peers.map(p => ({ name: p.HostName, online: !p.Offline, ip: (p.TailscaleIPs??[])[0] })),
    };
  } catch {
    return { online: false, ip: null, peers: 0, onlinePeers: 0, peerList: [] };
  }
}

async function fetchLVMThinPool() {
  try {
    const r = await fetch('http://192.168.50.13:9090/api/v1/query?query=node_lvm_thin_pool_data_percent%7Blv%3D%22data%22%2Cvg%3D%22pve%22%7D', { signal: AbortSignal.timeout(4000) });
    const d = await r.json();
    const val = d?.data?.result?.[0]?.value?.[1];
    return val !== undefined ? parseFloat(val) : null;
  } catch { return null; }
}

async function fetchClaudeRunning() {
  try {
    // Use 5-minute average to avoid false positives during brief restarts
    const r = await fetch('http://192.168.50.13:9090/api/v1/query?query=avg_over_time(jojeco_claude_running%5B5m%5D)', { signal: AbortSignal.timeout(4000) });
    const d = await r.json();
    const val = d?.data?.result?.[0]?.value?.[1];
    return val !== undefined ? parseInt(val) === 1 : null;
  } catch { return null; }
}

async function fetchLabServer2Detailed() {
  // Glances on S2 (CT100 LXC) can't see host filesystem — use Glances for CPU/RAM/temp
  // Pull real disk info from node_exporter (port 9100) which runs on the host with full fs access
  const glances = await fetchLabGlancesDetailed('192.168.50.13').catch(() => null);
  if (!glances) return { online: false };

  let disks = [];
  try {
    const neRes = await fetch('http://192.168.50.13:9100/metrics', { signal: AbortSignal.timeout(4000) });
    if (neRes.ok) {
      const text = await neRes.text();
      const SKIP_FSTYPES_S2 = new Set(['tmpfs', 'devtmpfs', 'squashfs', 'overlay', 'sysfs', 'proc', 'cgroup', 'cgroup2', 'pstore', 'efivarfs', 'ramfs']);
      const sizeEntries = parsePromValues(text, 'node_filesystem_size_bytes')
        .filter(m => !SKIP_FSTYPES_S2.has(m.labels.fstype) && m.value > 5368709120 && isRealMount(m.labels.mountpoint));
      const availEntries = parsePromValues(text, 'node_filesystem_avail_bytes');
      const seen = new Set();
      disks = sizeEntries.filter(m => {
        const key = Math.round(m.value / 1e9);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).map(m => {
        const avail = availEntries.find(a => a.labels.mountpoint === m.labels.mountpoint)?.value ?? 0;
        const used = m.value - avail;
        return { label: m.labels.mountpoint, used, size: m.value, percent: Math.round((used / m.value) * 1000) / 10 };
      });
    }
  } catch {}

  return { ...glances, disks };
}

// Server 4 has no Glances; adapt the SSH-based fetchServer4() to the lab-machine shape
async function fetchLabServer4Detailed() {
  const r = await fetchServer4();
  if (!r.online) return { online: false };
  return {
    online: true,
    cpu: r.cpu,
    mem: r.memory ? { used: r.memory.used * 1048576, total: r.memory.total * 1048576, percent: r.memory.percent } : null,
    disks: r.disk ? [{ label: '/', used: r.disk.used * 1073741824, size: r.disk.total * 1073741824, percent: r.disk.percent }] : [],
    gpu: null,
    temp: r.temps?.[0]?.value ?? null,
  };
}

app.get('/api/lab/overview', optionalAuthMiddleware, async (req, res) => {
  const [s1, s2, s3, s4, mini, jopc, macbook, services, tailscale, lvmThinPool, claudeRunning] = await Promise.all([
    fetchLabServer1Detailed(),
    fetchLabServer2Detailed(),
    fetchLabGlancesDetailed('192.168.50.12').catch(() => ({ online: false })),
    fetchLabServer4Detailed().catch(() => ({ online: false })),
    fetchLabGlancesDetailed('192.168.50.30').catch(() => ({ online: false })),
    fetchLabBurstMachine('192.168.50.20'),
    fetchLabBurstMachine('192.168.50.40'),
    Promise.all(CRITICAL_SERVICES.map(async s => {
      try {
        const r = await fetch(s.url, { signal: AbortSignal.timeout(3000) });
        return { ...s, online: r.ok || r.status < 500 };
      } catch { return { ...s, online: false }; }
    })),
    fetchTailscaleStatus(),
    fetchLVMThinPool(),
    fetchClaudeRunning(),
  ]);

  // Keyed by id: positional matching broke when server4 was added to LAB_MACHINES
  // (Mac Mini showed JoPc's data → "offline", Server 4 showed the Mac Mini's).
  const machineData = { server1: s1, server2: s2, server3: s3, server4: s4, macmini: mini, jopc, macbook };
  const machines = LAB_MACHINES.map(m => ({ ...m, ...(machineData[m.id] ?? { online: false }) }));

  // Compute health
  const issues = [];
  machines.filter(m => m.always_on).forEach(m => {
    if (!m.online) issues.push({ severity: 'critical', message: `${m.name} is offline` });
  });
  services.forEach(s => {
    if (!s.online) issues.push({ severity: 'critical', message: `${s.name} is down` });
  });
  // Tailscale runs on MacMini, not CT100 — not an alertable condition here (Jordan, 2026-07-06)
  // if (!tailscale.online) issues.push({ severity: 'critical', message: 'Tailscale is down' });
  machines.filter(m => m.online).forEach(m => {
    (m.disks ?? []).forEach(d => {
      const sizeBytes = d.size ?? d.total ?? 0;
      const freeBytes = sizeBytes - (d.used ?? 0);
      const freeGB = freeBytes / 1e9;
      const freePct = sizeBytes > 0 ? (freeBytes / sizeBytes) * 100 : 100;
      const diskName = d.label ?? d.drive ?? 'disk';
      // Large drives (>2TB): alert on absolute free space (<200GB warn, <50GB critical)
      // Smaller drives: alert on percentage (<15% warn, <5% critical)
      const isLarge = sizeBytes > 2e12;
      const warn = isLarge ? freeGB < 200 : freePct < 15;
      const crit = isLarge ? freeGB < 50  : freePct < 5;
      if (sizeBytes > 0 && warn) {
        const detail = isLarge ? `${freeGB.toFixed(0)}GB free` : `${freePct.toFixed(0)}% free`;
        issues.push({ severity: crit ? 'critical' : 'degraded', message: `${m.name} ${diskName} low: ${detail}` });
      }
    });
    if (m.cpu > 90) issues.push({ severity: 'degraded', message: `${m.name} CPU at ${m.cpu.toFixed(0)}%` });
    if (m.gpu?.temp > 80) issues.push({ severity: 'degraded', message: `${m.name} GPU temp ${m.gpu.temp}°C` });
    if (m.temp > 85) issues.push({ severity: 'degraded', message: `${m.name} CPU temp ${m.temp}°C` });
  });
  if (lvmThinPool !== null) {
    if (lvmThinPool > 85) issues.push({ severity: 'critical', message: `LVM thin pool CRITICAL: ${lvmThinPool.toFixed(1)}% — run docker system prune NOW` });
    else if (lvmThinPool > 70) issues.push({ severity: 'degraded', message: `LVM thin pool high: ${lvmThinPool.toFixed(1)}%` });
  }
  if (claudeRunning === false) issues.push({ severity: 'critical', message: 'Claude Code agent is NOT running — check jojeco-agent service' });

  const status = issues.some(i => i.severity === 'critical') ? 'critical'
               : issues.length > 0 ? 'degraded'
               : 'healthy';

  const serviceMap = Object.fromEntries(services.map(s => [s.id, s.online]));
  serviceMap.tailscale = tailscale.online;

  const safeMachines = req.isGuest ? machines.map(({ host, ...rest }) => rest) : machines;
  const safeTailscale = req.isGuest ? { online: tailscale?.online ?? false } : tailscale;
  res.json({ machines: safeMachines, status, issues, services: serviceMap, tailscale: safeTailscale, lvmThinPool, claudeRunning });
});

const LAB_PROCESS_HOSTS = {
  server1: { host: '192.168.50.10', os: 'windows' },
  server2: { host: '192.168.50.13', os: 'linux' },
  server3: { host: '192.168.50.12', os: 'linux' },
  server4: { host: '192.168.50.14', os: 'linux' },
  macmini: { host: '192.168.50.30', os: 'linux' },
  jopc:    { host: '192.168.50.20', os: 'windows' },
  macbook: { host: '192.168.50.40', os: 'linux' },
};

app.get('/api/lab/processes/:machineId', optionalAuthMiddleware, async (req, res) => {
  const entry = LAB_PROCESS_HOSTS[req.params.machineId];
  if (!entry) return res.status(404).json({ error: 'unknown machine' });
  // Guests don't get per-host process lists (reveals running software)
  if (req.isGuest) return res.json({ machine_id: req.params.machineId, processes: [] });

  try {
    const base = await glancesBase(entry.host);
    const r = await fetch(`${base}/processlist`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error('glances offline');
    const list = glancesUnwrap(await r.json());
    const processes = (Array.isArray(list) ? list : [])
      .map(p => ({ pid: p.pid, name: p.name, cpu: p.cpu_percent ?? 0, mem: p.memory_percent ?? 0 }))
      .sort((a, b) => b.cpu - a.cpu)
      .slice(0, 15);
    return res.json({ machine_id: req.params.machineId, processes });
  } catch {
    return res.json({ machine_id: req.params.machineId, processes: [] });
  }
});

// ============================================================================
// OPS DASHBOARD ROUTES
// ============================================================================

const GLANCES_NODES = [
  { id: 'server1', name: 'Server 1', host: '192.168.50.10', role: 'Plex + Games' },
  { id: 'server2', name: 'Server 2', host: '192.168.50.13', role: 'Docker Host' },
  { id: 'server3', name: 'Server 3', host: '192.168.50.12', role: 'LLM Node' },
  { id: 'macmini', name: 'Mac Mini', host: '192.168.50.30', role: 'DNS + Monitor' },
];

const OLLAMA_NODES = [
  { id: 'server3', name: 'Server 3', host: '192.168.50.12', role: 'GTX 1060 Max-Q' },
  { id: 'server1', name: 'Server 1', host: '192.168.50.10', role: 'GTX 1060' },
  { id: 'macbook', name: 'MacBook M4', host: '192.168.50.40', role: 'M4 (burst)' },
  { id: 'jopc',    name: 'JoPc',      host: '192.168.50.20', role: 'RTX 3080 Ti (burst)' },
];

async function fetchGlances(host) {
  const base = await glancesBase(host);
  const g = (path) => fetch(`${base}${path}`, { signal: AbortSignal.timeout(4000) }).then(r => r.json()).then(glancesUnwrap).catch(() => null);
  const [cpu, mem, fs, sensors] = await Promise.all([g('/cpu'), g('/mem'), g('/fs'), g('/sensors')]);
  if (!cpu && !mem) throw new Error('offline');
  return {
    cpu: cpu?.total ?? null,
    mem: mem ? { used: mem.used, total: mem.total, percent: mem.percent } : null,
    fs: (fs ?? []).map(d => ({ mnt_point: d.mnt_point, used: d.used, size: d.size, percent: d.percent })),
    sensors: (sensors ?? []).filter(s => s.value > 0 && s.value < 120).map(s => ({ label: s.label, value: s.value })),
  };
}

app.get('/api/ops/glances', authMiddleware, async (req, res) => {
  const results = await Promise.all(GLANCES_NODES.map(async node => {
    try {
      const data = await fetchGlances(node.host);
      return { ...node, online: true, ...data };
    } catch {
      return { ...node, online: false };
    }
  }));
  res.json(results);
});

app.get('/api/ops/fleet', optionalAuthMiddleware, async (req, res) => {
  const nodes = await Promise.all(OLLAMA_NODES.map(async node => {
    try {
      const r = await fetch(`http://${node.host}:11434/api/tags`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) throw new Error('not ok');
      const data = await r.json();
      const models = (data.models || []).map(m => ({ name: m.name, size: m.size }));
      return { ...node, online: true, models };
    } catch {
      return { ...node, online: false, models: [] };
    }
  }));

  let litellm = { online: false, spend: null };
  try {
    const [healthRes, spendRes] = await Promise.all([
      fetch(`http://192.168.50.13:4000/health/readiness`, {
        headers: { Authorization: `Bearer ${LITELLM_ADMIN_KEY}` },
        signal: AbortSignal.timeout(3000),
      }),
      fetch(`http://192.168.50.13:4000/global/spend`, {
        headers: { Authorization: `Bearer ${LITELLM_ADMIN_KEY}` },
        signal: AbortSignal.timeout(3000),
      }),
    ]);
    const health = await healthRes.json().catch(() => ({}));
    const spend = spendRes.ok ? await spendRes.json().catch(() => ({})) : {};
    litellm = { online: health.status === 'connected' || health.status === 'healthy', spend: spend.spend ?? null };
  } catch {}

  if (req.isGuest) {
    // Guests: status + model names only — no LAN IPs, no spend figures
    return res.json({ nodes: nodes.map(({ host, ...rest }) => rest), litellm: { online: litellm.online, spend: null } });
  }
  res.json({ nodes, litellm });
});

// Public stats for jojeco.ca (no auth)
app.get('/api/public/stats', async (req, res) => {
  try {
    const firstUser = db.prepare('SELECT id FROM users ORDER BY created_at ASC LIMIT 1').get();
    const count = firstUser
      ? db.prepare('SELECT COUNT(*) as n FROM services WHERE user_id = ?').get(firstUser.id)?.n ?? 0
      : 0;
    res.json({ online_services: count });
  } catch { res.json({ online_services: null }); }
});

// Server-side health checks — browser can't reach LAN IPs, API can
const serverHealthCache = new Map(); // serviceId -> {status, responseTime, checkedAt}

app.get('/api/services/health', optionalAuthMiddleware, async (req, res) => {
  let userId = req.user?.userId;
  if (!userId) {
    const firstUser = db.prepare('SELECT id FROM users ORDER BY created_at ASC LIMIT 1').get();
    if (!firstUser) return res.json({});
    userId = firstUser.id;
  }

  const services = db.prepare(
    'SELECT id, url, lan_url, health_check_url, health_check_interval FROM services WHERE user_id = ?'
  ).all(userId);

  const CACHE_TTL = 60_000;
  const results = {};

  await Promise.all(services.map(async svc => {
    const checkUrl = svc.health_check_url || svc.lan_url || svc.url;
    if (!checkUrl) { results[svc.id] = { status: 'unknown' }; return; }

    const cached = serverHealthCache.get(svc.id);
    if (cached && Date.now() - cached.checkedAt < CACHE_TTL) {
      results[svc.id] = cached; return;
    }

    const start = Date.now();
    try {
      const statusCode = await new Promise((resolve, reject) => {
        const parsed = new URL(checkUrl);
        const isHttps = parsed.protocol === 'https:';
        const lib = isHttps ? https : null;
        if (!lib) {
          // HTTP — use fetch
          fetch(checkUrl, { method: 'HEAD', signal: AbortSignal.timeout(5000) })
            .then(r => resolve(r.status)).catch(reject);
          return;
        }
        const req = https.request({
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: parsed.pathname + (parsed.search || ''),
          method: 'HEAD',
          timeout: 5000,
          rejectUnauthorized: false,
        }, res => { res.resume(); resolve(res.statusCode); });
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
        req.on('error', reject);
        req.end();
      });
      // Any HTTP response means the server is reachable — only connection failures = offline
      const result = { status: 'online', responseTime: Date.now() - start, checkedAt: Date.now() };
      serverHealthCache.set(svc.id, result);
      results[svc.id] = result;
    } catch {
      const result = { status: 'offline', checkedAt: Date.now() };
      serverHealthCache.set(svc.id, result);
      results[svc.id] = result;
    }
  }));

  res.json(results);
});

// ============================================================================
// CHAOS PAGE ROUTES — extracted to ./routes/chaos.js (Phase 3 route split)
// ============================================================================
app.use(chaosRoutes);

// ============================================================================
// START SERVER
// ============================================================================

// ============================================================================
// BACKGROUND HEALTH MONITOR — fires ntfy alerts on state changes
// ============================================================================

const NTFY_URL = 'http://192.168.50.13:8080/jojeco-alerts';
const MONITOR_SERVICES = [
  { id: 'plex',       name: 'Plex',       url: 'http://192.168.50.10:32400' },
  { id: 'nextcloud',  name: 'Nextcloud',  url: 'http://192.168.50.13:8880' },
  { id: 'authelia',   name: 'Authelia',   url: 'http://192.168.50.13:9091' },
  { id: 'sonarr',     name: 'Sonarr',     url: 'http://192.168.50.13:8989' },
  { id: 'radarr',     name: 'Radarr',     url: 'http://192.168.50.13:7878' },
  { id: 'bazarr',     name: 'Bazarr',     url: 'http://192.168.50.13:6767' },
  { id: 'litellm',    name: 'LiteLLM',    url: 'http://192.168.50.13:4000' },
  { id: 'ollama',     name: 'Ollama',     url: 'http://192.168.50.12:11434' },
  { id: 'ntfy',       name: 'ntfy',       url: 'http://192.168.50.13:8080' },
];

// Hysteresis to stop alert flapping: a service must fail FAIL_THRESHOLD
// consecutive polls before we declare it DOWN (and alert), and we only send a
// "recovered" alert if we actually alerted the outage. At the 2min poll
// interval, 3 strikes = ~6 min sustained failure before Jordan gets pinged.
// This kills the transient-timeout flap (Plex on the Windows box, Nextcloud
// under load) that produced DOWN/recovered pairs every ~10 min.
const FAIL_THRESHOLD = 3;
const serviceState = {}; // id → { fails, alerted }

async function checkOnce(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    return r.status < 500;
  } catch { return false; }
}

async function runHealthMonitor() {
  for (const svc of MONITOR_SERVICES) {
    // Retry within a single poll (2 extra tries) before counting a failure —
    // kills transient-timeout false positives that were flapping the
    // Nextcloud/Authelia alerts even with the consecutive-poll threshold.
    let online = await checkOnce(svc.url);
    if (!online) { await new Promise(r => setTimeout(r, 2000)); online = await checkOnce(svc.url); }
    if (!online) { await new Promise(r => setTimeout(r, 3000)); online = await checkOnce(svc.url); }

    const s = serviceState[svc.id] || (serviceState[svc.id] = { fails: 0, alerted: false });

    if (!online) {
      s.fails++;
      if (s.fails >= FAIL_THRESHOLD && !s.alerted) {
        s.alerted = true;
        console.log(`[monitor] ${svc.name} DOWN (${s.fails} consecutive)`);
        fetch(NTFY_URL, { method: 'POST', body: `⚠️ ${svc.name} is DOWN`, headers: { Priority: 'high', Tags: 'warning' } }).catch(() => {});
      }
    } else {
      if (s.alerted) {
        console.log(`[monitor] ${svc.name} recovered`);
        fetch(NTFY_URL, { method: 'POST', body: `✅ ${svc.name} recovered`, headers: { Tags: 'white_check_mark' } }).catch(() => {});
      }
      s.fails = 0;
      s.alerted = false;
    }
  }
}

// ============================================================================
// OLLAMA ACTIVE SESSIONS
// ============================================================================

app.get('/api/lab/ollama/ps', optionalAuthMiddleware, async (req, res) => {
  const results = await Promise.all(OLLAMA_NODES.map(async node => {
    try {
      const r = await fetch(`http://${node.host}:11434/api/ps`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) return { id: node.id, active: [] };
      const data = await r.json();
      return { id: node.id, active: (data.models || []).map(m => ({ name: m.name, size_vram: m.size_vram })) };
    } catch { return { id: node.id, active: [] }; }
  }));
  res.json(results);
});

// ============================================================================
// TEMP HISTORY
// ============================================================================

app.get('/api/lab/temps/history', optionalAuthMiddleware, (req, res) => {
  const { machine, hours = '24' } = req.query;
  const windowMs = Math.min(parseInt(hours) || 24, 168) * 60 * 60 * 1000;
  const since = Date.now() - windowMs;
  try {
    if (machine) {
      const rows = db.prepare('SELECT timestamp, cpu_temp, gpu_temp FROM temp_history WHERE machine_id = ? AND timestamp > ? ORDER BY timestamp ASC').all(machine, since);
      return res.json(rows);
    }
    const ids = ['server1','server2','server3','macmini','jopc','macbook'];
    const result = {};
    for (const id of ids) {
      result[id] = db.prepare('SELECT timestamp, cpu_temp, gpu_temp FROM temp_history WHERE machine_id = ? AND timestamp > ? ORDER BY timestamp ASC').all(id, since);
    }
    res.json(result);
  } catch { res.status(500).json({ error: 'DB error' }); }
});

async function pollTemps() {
  const now = Date.now();
  const tasks = [
    { id: 'server1', fn: () => fetchLabServer1Detailed() },
    { id: 'server2', fn: () => fetchLabServer2Detailed() },
    { id: 'server3', fn: () => fetchLabGlancesDetailed('192.168.50.12').catch(() => ({ online: false })) },
    { id: 'macmini', fn: () => fetchLabGlancesDetailed('192.168.50.30').catch(() => ({ online: false })) },
    { id: 'jopc',    fn: () => fetchLabBurstMachine('192.168.50.20') },
    { id: 'macbook', fn: () => fetchLabBurstMachine('192.168.50.40') },
  ];
  await Promise.allSettled(tasks.map(async ({ id, fn }) => {
    try {
      const data = await fn();
      if (!data.online) return;
      const cpuTemp = data.temp ?? null;
      const gpuTemp = data.gpu?.temp ?? null;
      if (cpuTemp !== null || gpuTemp !== null) {
        db.prepare('INSERT INTO temp_history (machine_id, timestamp, cpu_temp, gpu_temp) VALUES (?,?,?,?)').run(id, now, cpuTemp, gpuTemp);
      }
    } catch {}
  }));
  db.prepare('DELETE FROM temp_history WHERE timestamp < ?').run(now - 180 * 24 * 60 * 60 * 1000);
}

// ============================================================================
// SERVER CONTROLS — extracted to ./routes/controls.js (Phase 3 route split)
// ============================================================================
app.use(controlsRoutes);
app.use(gamingRoutes);
app.use(acRoutes);

// ============================================================================
// ALERTS / LOGS / AUTOMATION — extracted to ./routes/{alerts,logs,automation}.js
// (Phase 4 route split): ntfy alert feed, Loki container log tail, cron job status
// ============================================================================
app.use(alertsRoutes);
app.use(logsRoutes);
app.use(automationRoutes);

// ============================================================================
// UPDATE CHECKER
// ============================================================================

// ============================================================================
// LAB HOST-SERVICES HEALTH REGISTRY
// Returns health status for all known lab services grouped by host.
// NO API keys — unauthenticated TCP connect or public HTTP HEAD only.
// ============================================================================

// Check via HTTP HEAD (no auth, self-signed OK for LAN HTTPS)
async function httpPing(url, timeoutMs = 4000) {
  const start = Date.now();
  try {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    let statusCode;
    if (isHttps) {
      statusCode = await new Promise((resolve, reject) => {
        const req = https.request({
          hostname: parsed.hostname,
          port: parseInt(parsed.port) || 443,
          path: parsed.pathname + (parsed.search || ''),
          method: 'HEAD',
          timeout: timeoutMs,
          rejectUnauthorized: false,
        }, res => { res.resume(); resolve(res.statusCode); });
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
        req.on('error', reject);
        req.end();
      });
    } else {
      const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
      statusCode = r.status;
    }
    // Any HTTP response = service is reachable (401/403/405 all mean it's running)
    const online = statusCode < 500 || statusCode === 501;
    return { online, responseTime: Date.now() - start };
  } catch {
    return { online: false, responseTime: Date.now() - start };
  }
}

// Registry of lab services grouped by host — unauthenticated checks only
const LAB_HOST_SERVICES = [
  {
    host: 'CT100',
    hostIp: '192.168.50.13',
    services: [
      { id: 'nextcloud',      label: 'Nextcloud',        port: 8880, checkUrl: 'http://192.168.50.13:8880', quicklink: true, category: 'lab', externalUrl: 'https://cloud.jojeco.ca', icon: 'Cloud' },
      { id: 'paperless',      label: 'Paperless',        port: 8010, checkUrl: 'http://192.168.50.13:8010', quicklink: true, category: 'lab', externalUrl: null, icon: 'FileText' },
      { id: 'grafana',        label: 'Grafana',          port: 3002, checkUrl: 'http://192.168.50.13:3002', quicklink: true, category: 'lab', externalUrl: 'https://grafana.jojeco.ca', icon: 'BarChart2' },
      { id: 'portainer',      label: 'Portainer',        port: 9000, checkUrl: 'http://192.168.50.13:9000', quicklink: true, category: 'lab', externalUrl: 'https://portainer.jojeco.ca', icon: 'Box' },
      { id: 'gitea',          label: 'Gitea',            port: 3030, checkUrl: 'http://192.168.50.13:3030', quicklink: true, category: 'lab', externalUrl: null, icon: 'GitBranch' },
      { id: 'n8n',            label: 'n8n',              port: 5678, checkUrl: 'http://192.168.50.13:5678', quicklink: true, category: 'lab', externalUrl: null, icon: 'Workflow' },
      { id: 'odysseus',       label: 'Odysseus',         port: 7000, checkUrl: 'http://192.168.50.13:7000', quicklink: true, category: 'lab', externalUrl: 'https://ai.jojeco.ca', icon: 'Bot' },
      { id: 'homeassistant',  label: 'Home Assistant',   port: 8123, checkUrl: 'http://192.168.50.13:8123', quicklink: true, category: 'lab', externalUrl: null, icon: 'Home' },
      { id: 'actual-budget',  label: 'Actual Budget',    port: 5006, checkUrl: 'https://192.168.50.13:5006', quicklink: true, category: 'lab', externalUrl: null, icon: 'Banknote' },
      { id: 'hoarder',        label: 'Hoarder',          port: 3300, checkUrl: 'http://192.168.50.13:3300', quicklink: true, category: 'lab', externalUrl: null, icon: 'Archive' },
      { id: 'ntfy',           label: 'ntfy',             port: 8080, checkUrl: 'http://192.168.50.13:8080', quicklink: true, category: 'lab', externalUrl: 'https://ntfy.jojeco.ca', icon: 'Bell' },
      { id: 'overseerr',      label: 'Overseerr',        port: 5055, checkUrl: 'http://192.168.50.13:5055', quicklink: true, category: 'media', externalUrl: 'https://seerr.jojeco.ca', icon: 'Eye' },
      { id: 'tautulli',       label: 'Tautulli',         port: 8181, checkUrl: 'http://192.168.50.13:8181', quicklink: true, category: 'media', externalUrl: 'https://tautulli.jojeco.ca', icon: 'Activity' },
      { id: 'navidrome',      label: 'Navidrome',        port: 4533, checkUrl: 'http://192.168.50.13:4533', quicklink: true, category: 'media', externalUrl: 'https://navidrome.jojeco.ca', icon: 'Music' },
      { id: 'sonarr',         label: 'Sonarr',           port: 8989, checkUrl: 'http://192.168.50.13:8989', quicklink: true, category: 'media', externalUrl: null, icon: 'Tv' },
      { id: 'radarr',         label: 'Radarr',           port: 7878, checkUrl: 'http://192.168.50.13:7878', quicklink: true, category: 'media', externalUrl: null, icon: 'Film' },
      { id: 'prowlarr',       label: 'Prowlarr',         port: 9696, checkUrl: 'http://192.168.50.13:9696', quicklink: true, category: 'media', externalUrl: null, icon: 'Search' },
      { id: 'bazarr',         label: 'Bazarr',           port: 6767, checkUrl: 'http://192.168.50.13:6767', quicklink: true, category: 'media', externalUrl: null, icon: 'MessageSquare' },
      { id: 'lidarr',         label: 'Lidarr',           port: 8686, checkUrl: 'http://192.168.50.13:8686', quicklink: true, category: 'media', externalUrl: null, icon: 'Headphones' },
      { id: 'qbittorrent',    label: 'qBittorrent',      port: 9091, checkUrl: 'http://192.168.50.13:9091', quicklink: true, category: 'media', externalUrl: null, icon: 'Download' },
      { id: 'tdarr',          label: 'Tdarr',            port: 8265, checkUrl: 'http://192.168.50.13:8265', quicklink: true, category: 'media', externalUrl: null, icon: 'Video' },
      { id: 'duplicati',      label: 'Duplicati',        port: 8200, checkUrl: 'http://192.168.50.13:8200', quicklink: true, category: 'lab', externalUrl: null, icon: 'ShieldCheck' },
      { id: 'job-agent',      label: 'Job Agent',        port: 3400, checkUrl: 'http://192.168.50.13:3400', quicklink: true, category: 'lab', externalUrl: null, icon: 'Briefcase' },
      { id: 'jojeco-router',  label: 'jojeco-router',    port: 4001, checkUrl: 'http://192.168.50.13:4001', quicklink: true, category: 'lab', externalUrl: null, icon: 'Route' },
      { id: 'freshrss',        label: 'FreshRSS',          port: 8012, checkUrl: 'http://192.168.50.13:8012', quicklink: true, category: 'lab', externalUrl: null, icon: 'Rss' },
      { id: 'it-tools',        label: 'IT Tools',          port: 8014, checkUrl: 'http://192.168.50.13:8014', quicklink: true, category: 'lab', externalUrl: null, icon: 'Wrench' },
      { id: 'jojeco-chaosmonkey', label: 'ChaosMonkey',    port: 3006, checkUrl: 'http://192.168.50.13:3006', quicklink: true, category: 'lab', externalUrl: null, icon: 'Zap' },
      { id: 'jojeco-forge',    label: 'Forge',             port: 3200, checkUrl: 'http://192.168.50.13:3200', quicklink: true, category: 'lab', externalUrl: null, icon: 'Hammer' },
      { id: 'jojeco-playground', label: 'Playground',      port: 3100, checkUrl: 'http://192.168.50.13:3100', quicklink: true, category: 'lab', externalUrl: null, icon: 'Code' },
      { id: 'jojeco-prints',   label: '3D Prints',         port: 3015, checkUrl: 'http://192.168.50.13:3015', quicklink: true, category: 'lab', externalUrl: null, icon: 'Printer' },
      { id: 'jojeco-showcase', label: 'Showcase',          port: 3011, checkUrl: 'http://192.168.50.13:3011', quicklink: true, category: 'lab', externalUrl: null, icon: 'LayoutGrid' },
      { id: 'litellm-ui',      label: 'LiteLLM',           port: 4000, checkUrl: 'http://192.168.50.13:4000/ui', quicklink: true, category: 'lab', externalUrl: null, icon: 'Cpu' },
      { id: 'netdata',         label: 'Netdata',           port: 19999, checkUrl: 'http://192.168.50.13:19999', quicklink: true, category: 'lab', externalUrl: null, icon: 'LineChart' },
      { id: 'npm',             label: 'NPM Proxy',         port: 81,   checkUrl: 'http://192.168.50.13:81', quicklink: true, category: 'lab', externalUrl: null, icon: 'Waypoints' },
      { id: 'searxng',         label: 'SearXNG',           port: 8020, checkUrl: 'http://192.168.50.13:8020', quicklink: true, category: 'lab', externalUrl: null, icon: 'Compass' },
      { id: 'stirling-pdf',    label: 'Stirling PDF',      port: 8013, checkUrl: 'http://192.168.50.13:8013', quicklink: true, category: 'lab', externalUrl: null, icon: 'FileEdit' },
      { id: 'vikunja',         label: 'Vikunja',           port: 3456, checkUrl: 'http://192.168.50.13:3456', quicklink: true, category: 'lab', externalUrl: null, icon: 'CheckSquare' },
      { id: 'wallabag',        label: 'Wallabag',          port: 8011, checkUrl: 'http://192.168.50.13:8011', quicklink: true, category: 'lab', externalUrl: null, icon: 'BookOpen' },
      { id: 'wallos',          label: 'Wallos',            port: 8282, checkUrl: 'http://192.168.50.13:8282', quicklink: true, category: 'lab', externalUrl: null, icon: 'CreditCard' },
      { id: 'cadvisor',        label: 'cAdvisor',          port: 8090, checkUrl: 'http://192.168.50.13:8090', quicklink: true, category: 'lab', externalUrl: null, icon: 'PieChart' },
      { id: 'glances',         label: 'Glances',           port: 61208, checkUrl: 'http://192.168.50.13:61208', quicklink: true, category: 'lab', externalUrl: null, icon: 'Gauge' },
    ],
  },
  {
    host: 'Server 2 (Proxmox)',
    hostIp: '192.168.50.11',
    services: [
      { id: 'proxmox',         label: 'Proxmox',           port: 8006, checkUrl: 'https://192.168.50.11:8006', quicklink: true, category: 'lab', externalUrl: null, icon: 'Server' },
    ],
  },
  {
    host: 'Server 3 (S3)',
    hostIp: '192.168.50.12',
    services: [
      { id: 's3-speedtest',    label: 'Speedtest Tracker', port: 8765, checkUrl: 'http://192.168.50.12:8765', quicklink: true, category: 'lab', externalUrl: null, icon: 'Gauge' },
      { id: 's3-whisper',      label: 'faster-whisper',    port: 9000, checkUrl: 'http://192.168.50.12:9000', quicklink: true, category: 'lab', externalUrl: null, icon: 'Mic' },
      { id: 's3-piper',        label: 'piper-tts',         port: 8400, checkUrl: 'http://192.168.50.12:8400', quicklink: true, category: 'lab', externalUrl: null, icon: 'Volume2' },
      { id: 's3-openwebui',    label: 'Open WebUI',        port: 3000, checkUrl: 'http://192.168.50.12:3000', quicklink: true, category: 'lab', externalUrl: null, icon: 'MessageCircle' },
      { id: 's3-dozzle',       label: 'Dozzle',            port: 8015, checkUrl: 'http://192.168.50.12:8015', quicklink: true, category: 'lab', externalUrl: null, icon: 'ScrollText' },
    ],
  },
  {
    host: 'Server 1 (S1)',
    hostIp: '192.168.50.10',
    services: [
      { id: 's1-plex',         label: 'Plex',              port: 32400, checkUrl: 'http://192.168.50.10:32400/identity', quicklink: true, category: 'media', externalUrl: 'https://plex.jojeco.ca', icon: 'Play' },
      // NEVER tcpCheck 42420: vs-keeper arms a wake-on-connect listener on the
      // game port while VS is stopped, so probing it silently restarts the
      // server (~30s after any manual stop). Use the keeper's status API.
      { id: 's1-vintagestory', label: 'Vintage Story',     port: 42420, checkUrl: null, stateUrl: 'http://192.168.50.10:8767/status' },
      { id: 's1-mcmanager',    label: 'MC Manager',        port: 8765,  tcp: true, /* /status takes 2-4s, flapped against the 4s timeout */ quicklink: true, category: 'lab', externalUrl: null, icon: 'Gamepad2' },
    ],
  },
  {
    host: 'Mac Mini',
    hostIp: '192.168.50.30',
    services: [
      { id: 'macmini-kuma',    label: 'Uptime Kuma',       port: 3001, checkUrl: 'http://192.168.50.30:3001', quicklink: true, category: 'lab', externalUrl: null, icon: 'HeartPulse' },
      { id: 'macmini-adguard', label: 'AdGuard',           port: 3000, checkUrl: 'http://192.168.50.30:3000', quicklink: true, category: 'lab', externalUrl: null, icon: 'Shield' },
    ],
  },
];

// In-memory cache for host-services (30s TTL to avoid hammering remote hosts)
let labHostServicesCache = { at: 0, data: null };
const HOST_SERVICES_TTL = 30_000;

async function fetchLabHostServices() {
  const now = Date.now();
  if (labHostServicesCache.data && now - labHostServicesCache.at < HOST_SERVICES_TTL) {
    return labHostServicesCache.data;
  }
  const groups = await Promise.all(LAB_HOST_SERVICES.map(async group => {
    const services = await Promise.all(group.services.map(async svc => {
      let online = false;
      let responseTime = null;
      if (svc.stateUrl) {
        // Keeper-style JSON status API ({"state":"running|starting|sleeping"}).
        // Used for servers with wake-on-connect: a raw TCP probe of the GAME
        // port would be treated as a player connecting and wake the server, so
        // we must never tcpCheck those. See vs-keeper.ps1 on S1.
        try {
          const r = await fetch(svc.stateUrl, { signal: AbortSignal.timeout(4000) });
          if (r.ok) {
            const d = await r.json();
            online = d.state === 'running' || d.state === 'starting';
          }
        } catch { /* keeper unreachable -> offline */ }
      } else if (svc.tcp) {
        const ok = await tcpCheck(group.hostIp, svc.port, 3000);
        online = ok;
        responseTime = null;
      } else if (svc.checkUrl) {
        const r = await httpPing(svc.checkUrl, 4000);
        online = r.online;
        responseTime = r.responseTime;
      }
      return { ...svc, online, responseTime, checkedAt: Date.now() };
    }));
    return { host: group.host, hostIp: group.hostIp, services };
  }));
  labHostServicesCache = { at: Date.now(), data: groups };
  return groups;
}

app.get('/api/lab/host-services', authMiddleware, async (req, res) => {
  try {
    const data = await fetchLabHostServices();
    res.json({ checkedAt: Date.now(), groups: data });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// UPDATE CHECKER
// ============================================================================

// Cache update check results in memory (expensive to fetch from registry)
let updateCache = { checked: null, results: [] };

async function getRemoteDigest(imageRef) {
  // Parse registry/repo/tag from imageRef
  let registry = 'registry-1.docker.io';
  let repo = imageRef.split('@')[0]; // strip any existing digest
  let tag = 'latest';

  // Split tag
  const lastColon = repo.lastIndexOf(':');
  const lastSlash = repo.lastIndexOf('/');
  if (lastColon > lastSlash) {
    tag = repo.slice(lastColon + 1);
    repo = repo.slice(0, lastColon);
  }

  // Handle non-Docker Hub registries
  if (repo.includes('.') && repo.indexOf('.') < (repo.indexOf('/') > -1 ? repo.indexOf('/') : Infinity)) {
    const slashIdx = repo.indexOf('/');
    registry = repo.slice(0, slashIdx);
    repo = repo.slice(slashIdx + 1);
  } else if (!repo.includes('/')) {
    repo = `library/${repo}`; // Docker Hub official images
  }

  const headers = { Accept: 'application/vnd.docker.distribution.manifest.v2+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.list.v2+json' };

  if (registry === 'registry-1.docker.io') {
    try {
      const authRes = await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`, { signal: AbortSignal.timeout(8000) });
      if (authRes.ok) {
        const { token } = await authRes.json();
        headers.Authorization = `Bearer ${token}`;
      }
    } catch { /* proceed without auth */ }
  }

  const manifestRes = await fetch(`https://${registry}/v2/${repo}/manifests/${tag}`, { headers, signal: AbortSignal.timeout(10000) });
  if (!manifestRes.ok) return null;
  return manifestRes.headers.get('docker-content-digest');
}

async function checkContainerUpdates() {
  const r = await dockerRequest('/containers/json?all=0');
  const containers = r.body || [];

  const results = await Promise.allSettled(containers.map(async (c) => {
    const name = c.Names[0]?.replace('/', '') || c.Id.slice(0, 12);
    const image = c.Image;

    // Skip containers without a proper image tag (sha256 refs)
    if (image.startsWith('sha256:') || !image) return null;

    // Get local image digest
    const imgR = await dockerRequest(`/images/${encodeURIComponent(image)}/json`);
    const localDigests = imgR.body?.RepoDigests || [];
    const localDigest = localDigests[0]?.split('@')[1] || null;

    // Get remote digest
    let remoteDigest = null;
    try { remoteDigest = await getRemoteDigest(image); } catch { /* ignore */ }

    const updateAvailable = localDigest && remoteDigest && localDigest !== remoteDigest;

    return {
      id: c.Id.slice(0, 12),
      name,
      image,
      localDigest: localDigest ? localDigest.slice(0, 19) : null,
      remoteDigest: remoteDigest ? remoteDigest.slice(0, 19) : null,
      updateAvailable: updateAvailable || false,
      canCheck: !!(localDigest && remoteDigest),
    };
  }));

  return results.map(r => r.status === 'fulfilled' ? r.value : null).filter(Boolean);
}

app.get('/api/updates/available', authMiddleware, async (req, res) => {
  const force = req.query.force === '1';
  const cacheAgeMs = 30 * 60 * 1000; // 30 min cache
  if (!force && updateCache.checked && (Date.now() - updateCache.checked) < cacheAgeMs) {
    return res.json({ checked: updateCache.checked, results: updateCache.results, cached: true });
  }
  try {
    const results = await checkContainerUpdates();
    updateCache = { checked: Date.now(), results };
    res.json({ checked: updateCache.checked, results, cached: false });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/updates/apply', authMiddleware, async (req, res) => {
  const { containers: names } = req.body;
  if (!Array.isArray(names) || names.length === 0) return res.status(400).json({ error: 'containers array required' });

  // Start async job
  const jobId = `update-${Date.now()}`;
  triggerJobs[jobId] = { status: 'running', startedAt: Date.now(), finishedAt: null, output: null, error: null };
  res.json({ jobId, message: 'Update started' });

  (async () => {
    const lines = [];
    for (const name of names) {
      try {
        // Get image for this container
        const cR = await dockerRequest(`/containers/${name}/json`);
        const image = cR.body?.Config?.Image;
        if (!image) { lines.push(`${name}: could not find image`); continue; }

        lines.push(`Pulling ${image}...`);
        // Pull new image
        await new Promise((resolve, reject) => {
          const opts = { socketPath: '/var/run/docker.sock', path: `/images/create?fromImage=${encodeURIComponent(image)}`, method: 'POST' };
          const req2 = http.request(opts, dres => { dres.resume(); dres.on('end', resolve); });
          req2.on('error', reject);
          req2.end();
        });

        // Restart container to pick up new image
        await dockerRequest(`/containers/${name}/restart`, 'POST');
        lines.push(`${name}: updated and restarted`);
      } catch (e) {
        lines.push(`${name}: failed — ${e.message}`);
      }
    }
    updateCache = { checked: null, results: [] }; // invalidate cache
    triggerJobs[jobId] = { status: 'done', startedAt: triggerJobs[jobId].startedAt, finishedAt: Date.now(), output: lines.join('\n'), error: null };
  })().catch(e => {
    triggerJobs[jobId] = { ...triggerJobs[jobId], status: 'error', finishedAt: Date.now(), error: e.message };
  });
});

// ============================================================================
// SERVER-SIDE SERVICE HEALTH POLLER
// ============================================================================

// Cache of latest health result per serviceId
const serviceHealthCache = new Map();

async function runServiceHealthPoller() {
  try {
    // Fetch all services across all users
    const services = db.prepare('SELECT id, name, url, health_check_url, health_check_interval FROM services').all();
    await Promise.allSettled(services.map(async (svc) => {
      const checkUrl = svc.health_check_url || svc.url;
      if (!checkUrl) return;
      const startTime = Date.now();
      let status = 'offline';
      let statusCode = null;
      let responseTime = null;
      let error = null;
      try {
        const isPrivateHttps = checkUrl.startsWith('https://') && /https?:\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(checkUrl);
        if (isPrivateHttps) {
          // Use https module with rejectUnauthorized:false for internal self-signed certs
          await new Promise((resolve, reject) => {
            const req = https.request(checkUrl, { method: 'HEAD', rejectUnauthorized: false, timeout: 8000 }, (res) => {
              statusCode = res.statusCode;
              // 401/403/405/501 mean the service IS running but rejected our unauthed HEAD
              status = (res.statusCode < 500 || res.statusCode === 501) ? 'online' : 'offline';
              resolve();
            });
            req.on('error', (e) => { error = e.message?.slice(0, 100); reject(e); });
            req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
            req.end();
          });
        } else {
          const r = await fetch(checkUrl, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
          statusCode = r.status;
          // 401/403/405/501 mean the service IS running but rejected our unauthed HEAD
          status = (r.status < 500 || r.status === 501) ? 'online' : 'offline';
        }
        responseTime = Date.now() - startTime;
      } catch (e) {
        responseTime = Date.now() - startTime;
        error = e.message?.slice(0, 100);
        status = 'offline';
      }
      const ts = Date.now();
      serviceHealthCache.set(svc.id, { serviceId: svc.id, name: svc.name, status, statusCode, responseTime, error, checkedAt: ts });
      // Persist to health_checks table (keep last 288 per service = 24h at 5min intervals)
      db.prepare('INSERT INTO health_checks (service_id, status, response_time, status_code, timestamp, error) VALUES (?,?,?,?,?,?)').run(svc.id, status, responseTime, statusCode, ts, error);
      db.prepare('DELETE FROM health_checks WHERE service_id = ? AND timestamp < ?').run(svc.id, Date.now() - 7 * 24 * 3600000);
    }));
  } catch { /* don't crash the server */ }
}

app.get('/api/health/services', authMiddleware, (req, res) => {
  const results = Array.from(serviceHealthCache.values());
  res.json({ checkedAt: Date.now(), services: results });
});

app.get('/api/health/services/:serviceId/history', authMiddleware, (req, res) => {
  const { serviceId } = req.params;
  const limit = Math.min(parseInt(req.query.limit) || 288, 1000);
  const rows = db.prepare('SELECT status, response_time, status_code, timestamp, error FROM health_checks WHERE service_id = ? ORDER BY timestamp DESC LIMIT ?').all(serviceId, limit);
  const total = rows.length;
  const online = rows.filter(r => r.status === 'online').length;
  const uptimePct = total > 0 ? Math.round((online / total) * 1000) / 10 : null;
  const avgResponseTime = rows.filter(r => r.response_time).length > 0
    ? Math.round(rows.filter(r => r.response_time).reduce((s, r) => s + r.response_time, 0) / rows.filter(r => r.response_time).length)
    : null;
  res.json({ serviceId, uptimePct, avgResponseTime, history: rows });
});

// ============================================================================
// ADGUARD STATS PROXY — extracted to ./routes/adguard.js (Phase 3 route split)
// ============================================================================
app.use(adguardRoutes);

// ============================================================================
// JARVIS VOICE API PROXY — extracted to ./routes/jarvis.js (Phase 3 route split)
// ============================================================================
app.use(jarvisRoutes);

// ============================================================================
// MINECRAFT PROXY — extracted to ./routes/minecraft.js (Phase 4 route split)
// ============================================================================
app.use(minecraftRoutes);

// ============================================================================
// RESILIENCE / DR ROUTES — extracted to ./routes/resilience.js (Phase 4 split)
// failover HA status + activate/deactivate/sync-now, GDrive backup status
// ============================================================================
app.use(resilienceRoutes);

// ============================================================================
// KIOSK API ROUTES — extracted to ./routes/kiosk.js (Phase 3 route split)
// ============================================================================
app.use(kioskRoutes);
app.use(toolsRoutes);
app.use(jobsRoutes);

// ============================================================================
// ============================================================================
// BAMBU P1S PRINTER — MQTT STATUS POLLER
// ============================================================================
// Background: connects once to the printer's MQTT broker (TLS, self-signed cert)
// every 15 s, fires pushall, waits for the rich status payload, then caches it.
// Requests to /api/printer/p1s serve the last cached value instantly (no blocking).
// READ-ONLY: we only subscribe + publish pushall. No control commands.

import mqtt from 'mqtt';

const P1S_HOST   = '192.168.50.228';
const P1S_PORT   = 8883;
const P1S_USER   = 'bblp';
const P1S_PASS   = '583f2d55';
const P1S_SN     = '01P00C5C1203051';
const P1S_REPORT = `device/${P1S_SN}/report`;
const P1S_REQ    = `device/${P1S_SN}/request`;
const PUSHALL_MSG = JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall' } });

const SPEED_LABELS = { 1: 'Silent', 2: 'Standard', 3: 'Sport', 4: 'Ludicrous' };
const GCODE_STATE_MAP = {
  RUNNING: 'Printing', PAUSE: 'Paused', FINISH: 'Finished',
  FAILED: 'Failed', IDLE: 'Idle', PREPARE: 'Preparing',
  SLICING: 'Slicing', DOWNLOADING: 'Downloading',
};

let printerCache = { online: false, lastFetch: 0 };
let p1sPollTimer = null;

function p1sParsePayload(raw) {
  const d = raw.print ?? raw;
  // Active tray: ams.tray_now is a number (slot index across all AMS units)
  const trayNow  = d.ams?.tray_now ?? null;
  let activeTray = null;
  if (trayNow !== null && trayNow !== 255) {
    const amsIdx  = Math.floor(trayNow / 4);
    const trayIdx = trayNow % 4;
    const amsUnit = (d.ams?.ams ?? [])[amsIdx];
    activeTray = amsUnit?.tray?.[trayIdx] ?? null;
  }

  const hexToRgb = (hex) => {
    if (!hex) return null;
    const h = hex.replace(/FF$/i, '').padStart(6, '0');
    return `#${h.slice(0, 6).toUpperCase()}`;
  };

  const gcodeState = d.gcode_state ?? 'IDLE';
  return {
    online:          true,
    gcode_state:     GCODE_STATE_MAP[gcodeState] ?? gcodeState,
    job:             d.gcode_file ? d.gcode_file.replace(/\.3mf$/i, '').replace(/\.gcode$/i, '') : null,
    pct:             d.mc_percent ?? 0,
    layer:           d.layer_num ?? 0,
    total_layers:    d.total_layer_num ?? 0,
    remaining_min:   d.mc_remaining_time ?? null,
    nozzle_temp:     d.nozzle_temper != null ? Math.round(d.nozzle_temper * 10) / 10 : null,
    nozzle_target:   d.nozzle_target_temper ?? null,
    bed_temp:        d.bed_temper != null ? Math.round(d.bed_temper * 10) / 10 : null,
    bed_target:      d.bed_target_temper ?? null,
    speed_level:     SPEED_LABELS[d.spd_lvl] ?? 'Standard',
    active_tray:     trayNow,
    tray_color:      activeTray ? hexToRgb(activeTray.tray_color) : null,
    tray_type:       activeTray?.tray_type ?? null,
    print_error:     d.print_error ?? 0,
    lastFetch:       Date.now(),
  };
}

async function pollP1S() {
  return new Promise((resolve) => {
    const timeoutMs = 12000;
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      try { client.end(true); } catch (_) {}
      clearTimeout(tid);
      resolve(result);
    };

    const client = mqtt.connect({
      host: P1S_HOST,
      port: P1S_PORT,
      protocol: 'mqtts',
      username: P1S_USER,
      password: P1S_PASS,
      rejectUnauthorized: false,
      connectTimeout: 8000,
      reconnectPeriod: 0,
    });

    const tid = setTimeout(() => done({ online: false, lastFetch: Date.now() }), timeoutMs);

    client.on('connect', () => {
      client.subscribe(P1S_REPORT, (err) => {
        if (err) return done({ online: false, lastFetch: Date.now() });
        client.publish(P1S_REQ, PUSHALL_MSG);
      });
    });

    client.on('message', (_topic, payload) => {
      try {
        const raw = JSON.parse(payload.toString());
        // Wait for a rich payload (pushall response has many keys)
        if (raw.print && Object.keys(raw.print).length > 5) {
          done(p1sParsePayload(raw));
        }
      } catch (_) {}
    });

    client.on('error', () => done({ online: false, lastFetch: Date.now() }));
  });
}

async function runP1SPoll() {
  try {
    const result = await pollP1S();
    printerCache = result;
    console.log(`[p1s] polled — online:${result.online} state:${result.gcode_state ?? 'n/a'} pct:${result.pct ?? '-'}%`);
  } catch (e) {
    console.error('[p1s] poll error:', e.message);
    printerCache = { online: false, lastFetch: Date.now() };
  }
}

function startP1SPoller() {
  runP1SPoll();
  p1sPollTimer = setInterval(runP1SPoll, 15000);
}

app.get('/api/printer/p1s', optionalAuthMiddleware, (req, res) => {
  // Guests see printer state but not the job/file name
  if (req.isGuest) return res.json({ ...printerCache, job: printerCache.job ? 'Hidden' : null });
  res.json(printerCache);
});

// ============================================================================
// FILAMENT INVENTORY & 3D PRINTER WEBHOOKS
// ============================================================================

app.get('/api/filament', optionalAuthMiddleware, (req, res) => {
  try {
    const spools = db.prepare('SELECT * FROM filament_spools ORDER BY status ASC, created_at DESC').all();
    res.json(spools);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/filament/:id/update', authMiddleware, express.json(), (req, res) => {
  const { id } = req.params;
  const { weight_remaining_g, status, color_name, sku } = req.body;
  const now = Date.now();
  try {
    db.prepare(`
      UPDATE filament_spools 
      SET weight_remaining_g = ?, status = ?, color_name = COALESCE(?, color_name), sku = COALESCE(?, sku), updated_at = ?
      WHERE id = ?
    `).run(weight_remaining_g, status, color_name, sku, now, id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Webhook for Home Assistant to call on print completion
// HA automation payload: { "rfid": "...", "weight_used_g": 12.5, "tray_id_name": "A00-Y4", "color_hex": "E4BD68FF" }
// Caller must send header `X-Webhook-Secret: <PRINTER_WEBHOOK_SECRET>` (server/.env).
// Fails closed (503) if the secret isn't configured — this route is reachable
// from the internet via /api/ and mutates filament inventory.
const PRINTER_WEBHOOK_SECRET = process.env.PRINTER_WEBHOOK_SECRET || '';
function printerWebhookAuth(req, res, next) {
  if (!PRINTER_WEBHOOK_SECRET) return res.status(503).json({ error: 'Webhook not configured' });
  const given = Buffer.from(String(req.headers['x-webhook-secret'] || ''));
  const expected = Buffer.from(PRINTER_WEBHOOK_SECRET);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}
app.post('/api/printer/webhook/print-finished', printerWebhookAuth, express.json(), (req, res) => {
  const { rfid, weight_used_g, color_hex, tray_id_name } = req.body;
  
  if (!weight_used_g || weight_used_g <= 0) {
    return res.json({ success: false, reason: 'invalid_weight' });
  }

  try {
    const now = Date.now();
    // Try to find the exact spool. If no RFID, match by color_hex/tray_id_name and status='active'
    let spool = null;
    
    // We don't have RFID saved initially from the baseline, so we match on sku/color
    // The tray_id_name in AMS matches our sku prefix, e.g. "A00-Y4"
    if (tray_id_name) {
      const activeSpools = db.prepare(`SELECT * FROM filament_spools WHERE status = 'active'`).all();
      spool = activeSpools.find(s => s.sku && s.sku.includes(tray_id_name));
    }
    
    if (spool) {
      const newWeight = Math.max(0, spool.weight_remaining_g - weight_used_g);
      const newStatus = newWeight <= 0 ? 'empty' : 'active';
      db.prepare(`UPDATE filament_spools SET weight_remaining_g = ?, status = ?, updated_at = ? WHERE id = ?`)
        .run(newWeight, newStatus, now, spool.id);
        
      console.log(`[filament] Deducted ${weight_used_g}g from spool ${spool.id} (${spool.color_name}). Remaining: ${newWeight}g`);
      return res.json({ success: true, spool_id: spool.id, new_weight: newWeight });
    } else {
      console.log(`[filament] Could not find active spool matching tray_id_name: ${tray_id_name}`);
      return res.status(404).json({ success: false, reason: 'spool_not_found' });
    }
  } catch (error) {
    console.error('[filament] Webhook error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// Aggregated snapshot + SSE stream — shared data layer for the v3/v4 frontend.
//
// PERF (2026-07-11): Zero-wait paint architecture.
//
// The root cause of the 4.2 s /api/snapshot latency was building the snapshot
// on-request: every cold hit fired 14 upstream fetches in parallel, each up to
// 8 s, and the response blocked until all resolved.
//
// New approach:
//   • A background loop (snapshotTick) assembles the full snapshot every 15 s
//     and stores it in lastSnapshot[scope].  Sections with a longer TTL
//     (automation=60s, alerts=30s) are only refreshed when stale.
//   • /api/snapshot returns lastSnapshot immediately (<1 ms).  On first boot,
//     before the first tick finishes, it returns whatever sections are already
//     in snapshotCache (partial) — never blocks.
//   • /api/stream pushes lastSnapshot synchronously on connect, then sets up
//     the 15 s recurring tick.  No more "wait up to 15 s for first event".
//   • The section-level cache (snapshotCache) is still used by snapshotTick so
//     slow upstream calls (lab overview, host-services) are not re-fetched more
//     often than their TTL.
// ============================================================================

const snapshotCache = new Map(); // `${section}:${auth|guest}` → { at, data }
const SNAP_SECTIONS = {
  lab:              '/api/lab/overview',
  servicesHealth:   '/api/services/health',
  docker:           '/api/docker/containers',
  fleet:            '/api/ops/fleet',
  ollama:           '/api/lab/ollama/ps',
  media:            '/api/media/queue',
  system:           '/api/system/metrics',
  serverStatus:     '/api/controls/server-status',
  alerts:           '/api/alerts/recent',
  minecraft:        '/api/minecraft/status',
  gaming:           '/api/gaming/status',
  automation:       '/api/automation/status',
  torrents:         '/api/torrents/transfer',
  printer:          '/api/printer/p1s',
  labHostServices:  '/api/lab/host-services',
};
// Sections served to guests — must be optionalAuthMiddleware routes that shape
// their output on req.isGuest. Everything else is null in the guest snapshot.
const GUEST_SNAP_SECTIONS = new Set(['lab', 'servicesHealth', 'docker', 'fleet', 'ollama', 'printer']);
const SNAP_TTL_MS = { automation: 60000, alerts: 30000, labHostServices: 30000, gaming: 20000, default: 15000 };

// In-memory last-assembled snapshot per auth scope.
// null until the first background tick completes.
const lastSnapshot = { auth: null, guest: null };

/** Fetch all snapshot sections, reusing cache where fresh enough.
 *  This is called by the background tick — NOT on-request. */
async function buildSnapshotPayload(authHeader) {
  const auth = authHeader || '';
  const scope = auth ? 'auth' : 'guest';
  const out = {};
  await Promise.all(Object.entries(SNAP_SECTIONS).map(async ([s, path]) => {
    // Guest build self-fetches over loopback, which lanOrAuth routes treat as
    // LAN-trusted — only fetch sections whose routes do their own guest redaction.
    if (scope === 'guest' && !GUEST_SNAP_SECTIONS.has(s)) { out[s] = null; return; }
    const ttl = SNAP_TTL_MS[s] || SNAP_TTL_MS.default;
    const key = `${s}:${scope}`;
    const hit = snapshotCache.get(key);
    if (hit && Date.now() - hit.at < ttl) { out[s] = hit.data; return; }
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
        headers: auth ? { authorization: auth } : {},
        signal: AbortSignal.timeout(8000),
      });
      const data = r.ok ? await r.json() : null;
      out[s] = data;
      if (data !== null) snapshotCache.set(key, { at: Date.now(), data });
    } catch {
      out[s] = hit ? hit.data : null; // serve stale over nothing
    }
  }));
  return { at: Date.now(), sections: out };
}

/** Return the last assembled snapshot immediately, falling back to whatever
 *  snapshotCache sections exist if no full tick has completed yet. */
function getInstantSnapshot(scope) {
  if (lastSnapshot[scope]) return lastSnapshot[scope];
  // Pre-tick fallback: assemble from whatever is already cached (partial/empty)
  const out = {};
  for (const s of Object.keys(SNAP_SECTIONS)) {
    const hit = snapshotCache.get(`${s}:${scope}`);
    out[s] = hit ? hit.data : null;
  }
  return { at: Date.now(), sections: out };
}

// ── Background snapshot tick ──────────────────────────────────────────────────
const SSE_INTERVAL_MS = 15_000;

async function snapshotTick() {
  try {
    // Build both scopes in parallel so auth and guest caches stay warm
    const [authSnap, guestSnap] = await Promise.all([
      buildSnapshotPayload(`Bearer ${INTERNAL_TOKEN}`), // loopback-only internal token — auth-gated sections resolve
      buildSnapshotPayload(''),
    ]);
    // Auth scope background build uses a placeholder token; the section data
    // (lab, docker, etc.) is host-internal and identical — share the result.
    // Guest sections strip host IPs server-side in the individual routes.
    lastSnapshot.auth  = authSnap;
    lastSnapshot.guest = guestSnap;
    console.log(`[snapshot] tick complete — ${Object.keys(authSnap.sections).length} sections, auth ${JSON.stringify(authSnap).length} B`);
  } catch (err) {
    console.error('[snapshot] tick error:', err.message);
  }
}

// ── SSE stream ────────────────────────────────────────────────────────────────
const sseClients = new Set();

/** Push the last cached snapshot to a client — synchronous JSON stringify,
 *  no upstream fetches, no waiting. */
function pushInstantToClient(client) {
  try {
    const scope = client.auth ? 'auth' : 'guest';
    const payload = getInstantSnapshot(scope);
    client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch (err) {
    console.error('[SSE] instant push error:', err.message);
  }
}

/** Full push — called by the recurring tick interval (builds fresh if stale). */
async function pushToClient(client) {
  try {
    const payload = await buildSnapshotPayload(client.auth);
    const scope = client.auth ? 'auth' : 'guest';
    lastSnapshot[scope] = payload;
    client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch (err) {
    console.error('[SSE] push error:', err.message);
  }
}

// sseAuthMiddleware lives in ./lib/middleware.js (Phase 3 route split)

// POST /api/stream-ticket — trade the JWT (header) for a 30 s single-use stream ticket
app.post('/api/stream-ticket', authMiddleware, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ticket: issueTicket(req.user) });
});

// GET /api/stream — auth-gated SSE endpoint
app.get('/api/stream', sseAuthMiddleware, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // prevent nginx from buffering SSE frames
  res.flushHeaders();

  // Ticket clients have no header; they're authenticated, so use the auth scope.
  const auth = req.headers.authorization || `Bearer ${INTERNAL_TOKEN}`;
  const client = { res, auth, timer: null };
  sseClients.add(client);
  console.log(`[SSE] client connected (total: ${sseClients.size})`);

  // Push last snapshot immediately — synchronous, <1 ms, no upstream fetches.
  pushInstantToClient(client);

  // Recurring pushes aligned to the background tick cadence
  client.timer = setInterval(() => pushToClient(client), SSE_INTERVAL_MS);

  // Proxy-keepalive heartbeat (comment line — not a data event)
  const heartbeat = setInterval(() => {
    try { res.write(': heartbeat\n\n'); } catch { /* already closed */ }
  }, 30_000);

  req.on('close', () => {
    clearInterval(client.timer);
    clearInterval(heartbeat);
    sseClients.delete(client);
    console.log(`[SSE] client disconnected (total: ${sseClients.size})`);
  });
});

// ── /api/agent/status — condensed snapshot for AI agents / health checks ─────
app.use(agentStatusRouter(getInstantSnapshot));

// ── /api/snapshot — polling fallback, now instant (<1 ms) ────────────────────
app.get('/api/snapshot', optionalAuthMiddleware, (req, res) => {
  // Scope from the verified token (optionalAuthMiddleware), never from mere
  // header presence — an invalid/expired Bearer token must get the guest view.
  const scope = req.isGuest ? 'guest' : 'auth';
  const snap = getInstantSnapshot(scope);

  // Filter to requested sections if ?sections=... is provided
  if (req.query.sections) {
    const wanted = new Set(String(req.query.sections).split(',').filter(s => SNAP_SECTIONS[s]));
    const filtered = {};
    for (const s of wanted) filtered[s] = snap.sections[s] ?? null;
    return res.json({ at: snap.at, sections: filtered });
  }

  res.json(snap);
});

// ============================================================================

async function startServer() {
  await db.init();

  // Migrate: ensure temp_history table exists
  db.prepare('CREATE TABLE IF NOT EXISTS temp_history (id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id TEXT NOT NULL, timestamp INTEGER NOT NULL, cpu_temp REAL, gpu_temp REAL)').run();

  // Seed default admin user if users table is empty
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;
  const adminUserId = process.env.ADMIN_USER_ID;
  if (adminEmail && adminPassword && adminUserId) {
    const existing = db.prepare('SELECT COUNT(*) as count FROM users').get();
    if (existing.count === 0) {
      const hash = await hashPassword(adminPassword);
      const now = Date.now();
      db.prepare('INSERT INTO users (id, email, password_hash, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(adminUserId, adminEmail, hash, 'Jordan', now, now);
      console.log(`✅ Admin user seeded: ${adminEmail} (id: ${adminUserId})`);
    }
  }

  app.listen(PORT, () => {
    console.log(`🚀 JojeCo Dashboard API running on port ${PORT}`);
    console.log(`📊 Database: ${db.name}`);
  });

  // Internal ntfy health-monitor DISABLED 2026-06-22 — Uptime Kuma (Mac Mini :3001, 41
  // monitors, ntfy-wired) is now the canonical up/down alerter. Running both = double-alerts.
  // Function kept for reference / dashboard service-health display; just not the alert source.
  // await runHealthMonitor();
  // setInterval(runHealthMonitor, 2 * 60 * 1000);
  console.log('🔍 Internal health monitor disabled — Uptime Kuma is canonical');

  // Service health poller — checks all user-registered services every 5 min
  runServiceHealthPoller().catch(() => {});
  setInterval(() => runServiceHealthPoller().catch(() => {}), 5 * 60 * 1000);
  console.log('🩺 Service health poller started (5min interval)');

  // Start temp polling every 30 seconds
  pollTemps().catch(() => {});
  setInterval(() => pollTemps().catch(() => {}), 30 * 1000);
  console.log('🌡️  Temp poller started (30sec interval)');

  // Start P1S printer MQTT poller (15s interval, serves cached result)
  startP1SPoller();
  console.log('🖨️  P1S printer poller started (15s interval)');

  // Background snapshot tick — warms lastSnapshot so /api/snapshot and SSE
  // connect return data instantly on every subsequent request.
  // First tick fires immediately; subsequent ticks every 15 s.
  snapshotTick().catch(() => {}); // fire-and-forget; errors logged inside
  setInterval(() => snapshotTick().catch(() => {}), SSE_INTERVAL_MS);
  console.log('⚡ Snapshot background tick started (15 s interval)');
}

startServer().catch(console.error);
