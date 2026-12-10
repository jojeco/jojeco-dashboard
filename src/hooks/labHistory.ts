/**
 * labHistory — client-side ring buffers + observed state changes, fed once per
 * LIVE snapshot frame from useLabStream.mergeSections (never from the
 * localStorage-hydrated frame, so a page load can't invent history or events).
 *
 * Series keys: `${machine.id}:cpu`, `${machine.id}:ram`, `fleet:cpu`.
 * Persisted to sessionStorage so a reload keeps the sparklines.
 * shortcut: points are per-frame, not time-aligned — a hidden-tab gap is not drawn as a gap.
 */

const MAX_PTS = 80;          // ~20 min at the 15 s SSE cadence
const MAX_EVENTS = 30;
const SS_KEY = 'v5:labHistory';

export interface LabEvent { at: number; kind: 'up' | 'down'; text: string }

interface Store { lastAt: number; series: Record<string, number[]>; events: LabEvent[] }

function load(): Store {
  try {
    const s = JSON.parse(sessionStorage.getItem(SS_KEY) ?? '') as Store;
    if (s && typeof s.lastAt === 'number' && s.series && Array.isArray(s.events)) return s;
  } catch { /* empty or private mode */ }
  return { lastAt: 0, series: {}, events: [] };
}

const store: Store = typeof window === 'undefined' ? { lastAt: 0, series: {}, events: [] } : load();
// Previous live frame's up/down state — in memory only, so diffs are always live-vs-live.
let prevUp: Record<string, boolean> | null = null;

function push(key: string, v: number) {
  const next = [...(store.series[key] ?? []), v];
  store.series[key] = next.length > MAX_PTS ? next.slice(-MAX_PTS) : next;
}

interface LabLike { machines?: Array<{ id: string; name: string; online: boolean; cpu: number | null; mem: { percent: number } | null }> }
interface HostSvcLike { groups?: Array<{ host: string; services: Array<{ id: string; label: string; online: boolean }> }> }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function recordFrame(sections: Record<string, any>, at: number): void {
  if (!at || at <= store.lastAt) return; // same frame delivered twice (REST + SSE)
  store.lastAt = at;

  const lab = sections.lab as LabLike | null | undefined;
  const hs = sections.labHostServices as HostSvcLike | null | undefined;
  const up: Record<string, boolean> = { ...(prevUp ?? {}) };
  const labels: Record<string, string> = {};

  if (lab?.machines) {
    const cpus: number[] = [];
    for (const m of lab.machines) {
      up[`host:${m.id}`] = m.online;
      labels[`host:${m.id}`] = m.name;
      if (!m.online) continue;
      if (m.cpu != null) { push(`${m.id}:cpu`, m.cpu); cpus.push(m.cpu); }
      if (m.mem) push(`${m.id}:ram`, m.mem.percent);
    }
    if (cpus.length) push('fleet:cpu', cpus.reduce((a, b) => a + b, 0) / cpus.length);
  }
  for (const g of hs?.groups ?? []) {
    for (const s of g.services) {
      const k = `svc:${g.host}:${s.id}`;
      up[k] = s.online;
      labels[k] = `${s.label} · ${g.host}`;
    }
  }

  if (prevUp) {
    for (const [k, isUp] of Object.entries(up)) {
      if (k in prevUp && prevUp[k] !== isUp && labels[k]) {
        store.events.unshift({ at, kind: isUp ? 'up' : 'down', text: `${labels[k]} ${isUp ? 'back up' : 'went down'}` });
      }
    }
    store.events.length = Math.min(store.events.length, MAX_EVENTS);
  }
  prevUp = up;

  try { sessionStorage.setItem(SS_KEY, JSON.stringify(store)); } catch { /* quota/private */ }
}

/** Returns the series array (new reference after every push, so it works as a memo/effect dep). */
export function getSeries(key: string): number[] {
  return store.series[key] ?? [];
}

export function getEvents(): LabEvent[] {
  return store.events;
}
