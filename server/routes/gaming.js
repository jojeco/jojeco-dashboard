// Gaming server routes — aggregates the Server 1 (Windows) game-server managers
// into one dashboard-friendly snapshot, and proxies control actions.
//
// Backends (both on Server 1, 192.168.50.10):
//   • Minecraft manager (mc_manager.py) — http://192.168.50.10:8765
//       GET  /status           → { <id>: {id,name,public_port,backend_port,status}, ... }
//                                status ∈ "running" | "sleeping" | "starting" | "stopped"
//       GET  /logs/<id>        → { logs: string[] }   (recent warn+error lines from log4j)
//       GET  /errors/<id>      → { errors: string[] } (error-only lines)
//       POST /<id>/start | /<id>/stop | /<id>/restart   (CORS: GET, POST, OPTIONS)
//       lazymc fronts each server: "sleeping" = wakes automatically on player join.
//   • Vintage Story keeper (vs-keeper.ps1) — http://192.168.50.10:8767
//       GET  /status        → { state, players, uptime_s }
//       POST /start | /stop  (POST requires a Content-Length / body)
//       No /restart on the VS keeper → implemented here as stop-then-start.
//       No log endpoint — VS keeper only exposes /status, /start, /stop.
//
// Everything is best-effort: when S1 is off (game rigs powered down), /status
// returns { s1Online:false } and control actions surface a clear error.
import express from 'express';
import { readFileSync, writeFileSync, renameSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { authMiddleware } from '../auth.js';

const router = express.Router();

const MC_BASE  = 'http://192.168.50.10:8765';
const VS_BASE  = 'http://192.168.50.10:8767';
const PAL_BASE = 'http://192.168.50.10:8768';

// Valid Minecraft server ids come from the manager's /status keys; we still keep
// a static allow-list of known ids as a guard for the control endpoints.
const MC_IDS = new Set(['main', 'bmc4', 'ftb', 'crossplay', 'homestead']);
const ACTIONS = new Set(['start', 'stop', 'restart']);

// ── Active servers ────────────────────────────────────────────────────────────
// CT100's incident-monitor.py decides which MC servers are "active" (player seen in the last N days, or mode
// "always") and keeps them running. Single writer per file, both in server/data (= /app/data in the container):
//   game-modes.json  — written HERE only: { <id>: "auto" | "always" | "off" }  (missing = auto)
//   game-active.json — written by the monitor only: { updated, window_days, max_active, dry_run, servers:{<id>:{...}} }
const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const MODES_FILE = join(DATA_DIR, 'game-modes.json');
const ACTIVE_FILE = join(DATA_DIR, 'game-active.json');
const MODES = new Set(['auto', 'always', 'off']);
const readJson = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return d; } };

// ── Status aggregation ────────────────────────────────────────────────────────
// GET /api/gaming/status — one payload for the whole Gaming tab.
// Shape: { s1Online, minecraft:[...], vintageStory:{...}, palworld:{status,players?,uptime_s?} }
router.get('/api/gaming/status', authMiddleware, async (req, res) => {
  const out = { s1Online: false, minecraft: [], vintageStory: null, palworld: null };

  // Minecraft manager
  let mcOk = false;
  try {
    const r = await fetch(`${MC_BASE}/status`, { signal: AbortSignal.timeout(4000) });
    if (r.ok) {
      const data = await r.json();
      const modes = readJson(MODES_FILE, {});
      const act = readJson(ACTIVE_FILE, {});
      out.activeServers = { dryRun: act.dry_run ?? true, windowDays: act.window_days ?? 5, maxActive: act.max_active ?? 2, updated: act.updated ?? null };
      out.minecraft = Object.values(data).map((s) => {
        const names = Array.isArray(s.players) ? s.players : [];
        const a = act.servers?.[s.id] ?? {};
        return {
          mode: MODES.has(modes[s.id]) ? modes[s.id] : 'auto',
          active: !!a.active,                 // as last computed by the monitor (every 5 min)
          activeMode: a.mode ?? null,         // mode the monitor last saw; differs right after a toggle
          lastSeen: a.last_seen ?? null,      // epoch s of last player on the server
          capped: !!a.capped,
          wouldStart: !!a.would_start,
          blocked: a.blocked ?? null,
          id: s.id,
          name: s.name,
          status: s.status,                 // running | sleeping | starting | stopped
          port: s.public_port ?? null,
          players: names.length > 0 ? names.length : (typeof s.players === 'number' ? s.players : undefined),
          playerNames: names.length > 0 ? names : undefined,
        };
      });
      mcOk = true;
    }
  } catch { /* S1 or MC manager unreachable */ }

  // Vintage Story keeper
  let vsOk = false;
  try {
    const r = await fetch(`${VS_BASE}/status`, { signal: AbortSignal.timeout(4000) });
    if (r.ok) {
      const d = await r.json();
      out.vintageStory = {
        status: d.state ?? 'unknown',     // running | sleeping | stopped
        players: typeof d.players === 'number' ? d.players : undefined,
        uptime_s: typeof d.uptime_s === 'number' ? d.uptime_s : undefined,
        port: 42420,                       // VS default game port (informational)
      };
      vsOk = true;
    }
  } catch { /* VS keeper unreachable */ }

  // Palworld keeper
  let palOk = false;
  try {
    const r = await fetch(`${PAL_BASE}/status`, { signal: AbortSignal.timeout(4000) });
    if (r.ok) {
      const d = await r.json();
      out.palworld = {
        status: d.state ?? 'unknown',
        players: typeof d.players === 'number' ? d.players : undefined,
        uptime_s: typeof d.uptime_s === 'number' ? d.uptime_s : undefined,
        port: 8211,
      };
      palOk = true;
    }
  } catch { /* pal keeper unreachable */ }

  // If any manager answered, S1 is up enough to run game servers.
  out.s1Online = mcOk || vsOk || palOk;
  res.json(out);
});

// PUT /api/gaming/:server/mode  { mode: "auto" | "always" | "off" }  (PUT: POST /:server/:action is the control route)
router.put('/api/gaming/:server/mode', authMiddleware, (req, res) => {
  const { server } = req.params;
  const mode = req.body?.mode;
  if (!MC_IDS.has(server)) return res.status(400).json({ error: 'Unknown game server' });
  if (!MODES.has(mode)) return res.status(400).json({ error: 'mode must be auto, always or off' });
  try {
    const modes = readJson(MODES_FILE, {});
    modes[server] = mode;
    writeFileSync(`${MODES_FILE}.tmp`, JSON.stringify(modes, null, 1));
    renameSync(`${MODES_FILE}.tmp`, MODES_FILE); // atomic: the monitor never reads a half-written file
    return res.json({ ok: true, message: `${server} mode set to ${mode} — applied on the next check (within 5 min)` });
  } catch (e) {
    return res.status(500).json({ error: `Could not save mode — ${e.message}` });
  }
});

// ── Control ────────────────────────────────────────────────────────────────────
// POST /api/gaming/:server/:action  where server ∈ MC ids ∪ {'vs'}, action ∈ start|stop|restart
router.post('/api/gaming/:server/:action', authMiddleware, async (req, res) => {
  const { server, action } = req.params;
  if (!ACTIONS.has(action)) return res.status(400).json({ error: 'Invalid action' });

  try {
    if (server === 'palworld') {
      if (action === 'restart') {
        await palPost('/stop');
        await new Promise((r) => setTimeout(r, 3000));
        await palPost('/start');
        return res.json({ ok: true, message: 'Palworld restarting (stop → start)' });
      }
      await palPost(`/${action}`);
      return res.json({ ok: true, message: `Palworld ${action} sent` });
    }

    if (server === 'vs') {
      // VS keeper exposes only /start and /stop (POST needs a body). Restart = stop→start.
      if (action === 'restart') {
        await vsPost('/stop');
        // brief pause so the graceful /stop begins its save before we relaunch
        await new Promise((r) => setTimeout(r, 1500));
        await vsPost('/start');
        return res.json({ ok: true, message: 'Vintage Story restarting (stop → start)' });
      }
      await vsPost(`/${action}`);
      return res.json({ ok: true, message: `Vintage Story ${action} sent` });
    }

    if (MC_IDS.has(server)) {
      // mc_manager pattern: POST /<id>/<action>. lazymc still owns auto sleep/wake;
      // these are the manual overrides the dashboard drives.
      // FIRE-AND-FORGET (2026-07-12 live BMC4 test): mc_manager blocks until a graceful
      // stop completes — modded-server saves exceed any sane HTTP timeout, so the old
      // 15s await reported false "unreachable" while the stop actually worked. Now:
      // kick the request (2min ceiling), surface only FAST failures (3s window), and
      // let the status poll show the real transition.
      let failed = null;
      const kicked = fetch(`${MC_BASE}/${server}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(120000),
      }).then(
        (r) => { if (!r.ok) failed = `MC manager ${r.status}`; },
        (e) => { failed = e.message; },
      );
      await Promise.race([kicked, new Promise((r) => setTimeout(r, 3000))]);
      if (failed) return res.status(502).json({ error: `Game server unreachable — ${failed}` });
      return res.json({ ok: true, message: `${server} ${action} sent — watch status for the transition` });
    }

    return res.status(400).json({ error: 'Unknown game server' });
  } catch (e) {
    // Timeout / connection refused → S1 or the manager is down.
    return res.status(502).json({ error: `Game server unreachable — ${e.message}` });
  }
});

// ── Logs / errors (MC only) ───────────────────────────────────────────────────
// GET /api/gaming/:server/logs   → { logs: string[] }
// GET /api/gaming/:server/errors → { errors: string[] }
// VS keeper has no log endpoint; returns a clear 404 note so the UI can handle it.
router.get('/api/gaming/:server/logs', authMiddleware, async (req, res) => {
  const { server } = req.params;
  if (server === 'vs') return res.json({ logs: [], unavailable: true, reason: 'VS keeper has no log endpoint' });
  if (!MC_IDS.has(server)) return res.status(400).json({ error: 'Unknown game server' });
  try {
    const r = await fetch(`${MC_BASE}/logs/${server}`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return res.status(502).json({ logs: [], unavailable: true, reason: `mc_manager ${r.status}` });
    const data = await r.json();
    return res.json({ logs: Array.isArray(data.logs) ? data.logs : [] });
  } catch (e) {
    return res.json({ logs: [], unavailable: true, reason: `S1 unreachable — ${e.message}` });
  }
});

router.get('/api/gaming/:server/errors', authMiddleware, async (req, res) => {
  const { server } = req.params;
  if (server === 'vs') return res.json({ errors: [], unavailable: true, reason: 'VS keeper has no log endpoint' });
  if (!MC_IDS.has(server)) return res.status(400).json({ error: 'Unknown game server' });
  try {
    const r = await fetch(`${MC_BASE}/errors/${server}`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return res.status(502).json({ errors: [], unavailable: true, reason: `mc_manager ${r.status}` });
    const data = await r.json();
    return res.json({ errors: Array.isArray(data.errors) ? data.errors : [] });
  } catch (e) {
    return res.json({ errors: [], unavailable: true, reason: `S1 unreachable — ${e.message}` });
  }
});

async function vsPost(path) {
  const r = await fetch(`${VS_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}', // VS keeper POST requires a Content-Length / body
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`VS keeper ${r.status}`);
  return r.json().catch(() => ({}));
}

async function palPost(path) {
  const r = await fetch(`${PAL_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(`pal keeper ${r.status}`);
  return r.json().catch(() => ({}));
}

// ── Chunky pregen progress (MC only) ─────────────────────────────────────────
// GET /api/gaming/:server/chunky → proxies mc_manager /chunky/<id>
// Returns { running, percent?, eta?, rate?, world?, chunks?, current_x?, current_z? }
router.get('/api/gaming/:server/chunky', authMiddleware, async (req, res) => {
  const { server } = req.params;
  if (!MC_IDS.has(server)) return res.status(400).json({ error: 'Unknown game server' });
  try {
    const r = await fetch(`${MC_BASE}/chunky/${server}`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return res.json({ running: false, error: `mc_manager ${r.status}` });
    return res.json(await r.json());
  } catch (e) {
    return res.json({ running: false, error: `S1 unreachable — ${e.message}` });
  }
});
export default router;
