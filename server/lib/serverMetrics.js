// Multi-server metric fetchers (S1 windows_exporter + OhmGraphite, S2 Netdata,
// S3 node_exporter, S4 SSH + /proc, Glances API v4/v5, burst machines) plus the
// small helpers they share with server.js. Extracted from server.js; bodies
// byte-identical.

import { readdir, readFile } from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { parsePromValues } from './prometheus.js';

const execFileAsync = promisify(execFile);

const NETDATA_URL = process.env.NETDATA_URL || 'http://netdata:19999';

export async function fetchNetdata(path) {
  const res = await fetch(`${NETDATA_URL}${path}`);
  if (!res.ok) throw new Error(`Netdata responded with ${res.status}`);
  return res.json();
}

// Return the numeric value for a named dimension from a Netdata data row.
// labels: ["time", "dim1", "dim2", ...], data: [timestamp, val1, val2, ...]
export function netdataValue(labels, data, name) {
  const idx = labels.indexOf(name);
  return idx > 0 && data ? Math.abs(Number(data[idx])) : 0;
}

export async function fetchServer1() {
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

export async function fetchServer2() {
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

export async function fetchServer4() {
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

export async function fetchServer3() {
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

const SKIP_FS_PATHS = new Set(['/etc/hostname', '/etc/hosts', '/etc/resolv.conf']);
// macOS APFS internal volumes to skip (not user-facing)
const SKIP_FS_PREFIXES = ['/etc/', '/proc/', '/sys/', '/dev/', '/run/', '/System/Volumes/VM', '/System/Volumes/Preboot', '/System/Volumes/Recovery', '/System/Volumes/Hardware', '/System/Volumes/Update', '/private/var/'];
// Windows hidden volume pattern (e.g., HarddiskVolume3)
const WIN_RAW_VOLUME_RE = /^HarddiskVolume\d+$/i;

export function isRealMount(path) {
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

// Glances 5 moved the REST API version path from 4 to 5 (Watchtower upgraded CT100's container 2026-12-06)
const glancesApiVersion = {}; // host -> { v, at }
export async function glancesBase(host) {
  const c = glancesApiVersion[host];
  if (!c || (!c.found && Date.now() - c.at > 300000)) {
    const probe = v => fetch(`http://${host}:61208/api/${v}/cpu`, { signal: AbortSignal.timeout(3000) }).then(r => r.ok).catch(() => false);
    const [v4, v5] = await Promise.all([probe('4'), probe('5')]);
    glancesApiVersion[host] = { v: v5 && !v4 ? '5' : '4', found: v4 || v5, at: Date.now() };
  }
  return `http://${host}:61208/api/${glancesApiVersion[host].v}`;
}
// Glances 5 wraps list endpoints (fs, sensors, gpu, processlist) as {"data": [...]}
export const glancesUnwrap = j => (j && !Array.isArray(j) && Array.isArray(j.data)) ? j.data : j;

export async function fetchLabGlancesDetailed(host) {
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

export async function fetchLabBurstMachine(host) {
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
