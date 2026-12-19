/**
 * useSnapshot — shared data layer for the v3 dashboard.
 *
 * Phase 2: SnapshotProvider now drives data via SSE (useLabStream) instead of
 * polling. All pages read from this shared context via useSnapshot(section?).
 * The polling fallback is still available via refresh() for manual reloads.
 *
 * Consumers are unchanged — same API: { data, at, loading, refresh }.
 */
import { createContext, useContext, ReactNode } from 'react';
import { useLabStream } from './useLabStream';
import type { StreamStatus } from './useLabStream';
export type { StreamStatus };

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PrinterStatus {
  online: boolean;
  gcode_state?: string;
  job?: string | null;
  pct?: number;
  layer?: number;
  total_layers?: number;
  remaining_min?: number | null;
  nozzle_temp?: number | null;
  nozzle_target?: number | null;
  bed_temp?: number | null;
  bed_target?: number | null;
  speed_level?: string;
  active_tray?: number | null;
  tray_color?: string | null;
  tray_type?: string | null;
  print_error?: number;
  lastFetch?: number;
}

export interface LabHostService {
  id: string;
  label: string;
  port?: number;
  online: boolean;
  responseTime?: number | null;
  checkedAt?: number;
  tcp?: boolean;
}
export interface LabHostServicesGroup {
  host: string;
  hostIp: string;
  services: LabHostService[];
}
// Alias — legacy Services page (phase-c) imports this name
export type LabHostGroup = LabHostServicesGroup;
export interface LabHostServicesSection {
  checkedAt: number;
  groups: LabHostServicesGroup[];
}

export interface SnapshotSections {
  lab: LabSection | null;
  servicesHealth: ServicesHealthSection | null;
  docker: DockerContainer[] | null;
  fleet: FleetSection | null;
  localModels: LocalModelsSection | null;
  ollama: OllamaSession[] | null;
  media: unknown | null;
  system: unknown | null;
  serverStatus: unknown | null;
  alerts: NtfyAlert[] | null;
  automation: AutomationJob[] | null;
  labHostServices: LabHostServicesSection | null;
  torrents: unknown | null;
  minecraft: Record<string, McServer> | null;
  gaming: GamingSection | null;
  printer: PrinterStatus | null;
}

export interface GamingMcServer {
  id: string;
  name: string;
  status: string;              // running | sleeping | starting | stopped
  port: number | null;
  players?: number;
  playerNames?: string[];
  // Active-server tracking (CT100 incident-monitor.py, every 5 min)
  mode?: GameMode;             // the saved toggle
  active?: boolean;            // monitor's verdict: kept on
  activeMode?: GameMode | null; // mode the monitor last applied (differs right after a toggle)
  lastSeen?: number | null;    // epoch seconds a player was last on
  capped?: boolean;            // qualifies but over the concurrency cap
  wouldStart?: boolean;        // dry-run: the monitor would start it now
  blocked?: string | null;     // why an auto-start is being held back
}
export type GameMode = 'auto' | 'always' | 'off';
export interface GamingActiveServers { dryRun: boolean; windowDays: number; maxActive: number; updated: number | null }
export interface GamingVintageStory {
  status: string;              // running | sleeping | stopped
  players?: number;
  uptime_s?: number;
  port?: number;
}
export interface GamingPalworld {
  status: string;
  players?: number;
  uptime_s?: number;
  port?: number;
}
export interface GamingSection {
  s1Online: boolean;
  minecraft: GamingMcServer[];
  vintageStory: GamingVintageStory | null;
  palworld: GamingPalworld | null;
  activeServers?: GamingActiveServers;
}

export interface Disk { label: string; used: number; size: number; percent: number }
export interface Gpu  { name: string; temp: number | null; utilization: number | null; mem_percent: number | null; nvenc_util: number | null }
export interface Machine {
  id: string; name: string; host: string; role: string; os: string;
  always_on: boolean; gpu_label: string | null; online: boolean;
  cpu: number | null;
  mem: { used: number; total: number; percent: number } | null;
  disks: Disk[];
  gpu: Gpu | null;
  temp: number | null;
}
export interface LabSection {
  machines: Machine[];
  status: 'healthy' | 'degraded' | 'critical';
  issues: Array<{ severity: string; message: string }>;
  services: Record<string, boolean>;
  tailscale: unknown;
  lvmThinPool: number | null;
  claudeRunning: boolean | null;
}
export interface ServicesHealthSection {
  [id: string]: { status: 'online' | 'offline' | 'unknown'; responseTime?: number; checkedAt?: number };
}
export interface DockerContainer { name: string; state: string; health: string; status: string }
export interface OllamaNode {
  id: string; name: string; host: string; role: string; online: boolean;
  models: Array<{ name: string; size: number }>;
}
export interface FleetSection {
  nodes: OllamaNode[];
  litellm: { online: boolean; spend: number | null };
}
export interface LocalModel {
  name: string;
  size: number | null;
  sizeVram: number | null;
  sizeCpu: number | null;
  context: number | null;
  expiresAt: string | null;
}
export interface LocalModelNode {
  id: string;
  name: string;
  host?: string;
  role: string;
  online: boolean;
  state: 'online' | 'offline' | 'asleep';
  models: LocalModel[];
  installedModelCount: number;
  installedModels: Array<{ name: string; size: number | null }>;
  cpu: number | null;
  memory: { used: number; total: number; percent: number } | null;
  gpu: { utilization: number | null; vramUsed: number | null; vramTotal: number | null; temperature: number | null } | null;
}
export interface LocalModelsSection {
  checkedAt: number;
  nodes: LocalModelNode[];
  throughput: Array<{ model: string; requestsPerMinute: number; tokensPerMinute: number }> | null;
}
export interface OllamaSession { id: string; active: Array<{ name: string; size_vram?: number }> }
export interface NtfyAlert { id: string; time: number; title: string | null; message: string; priority: number; tags: string[] }
export interface AutomationJob { id: string; label: string; schedule: string; status: string; lastRun: string | null; lastLines: string[] }
export interface McServer { id: string; name: string; port: number; status: 'running' | 'starting' | 'stopped'; players?: string[] }

// ─── Context ──────────────────────────────────────────────────────────────────

interface SnapshotContextValue {
  data: SnapshotSections | null;
  at: number | null;
  loading: boolean;
  /** True while displayed data comes from the localStorage cache (>60 s old).
   *  The LiveIndicator shows "SYNCING…" instead of "LIVE" when stale=true. */
  stale: boolean;
  refresh: () => void;
  /** SSE connection state — used by the LiveIndicator in App.tsx */
  streamStatus: StreamStatus;
}

const SnapshotContext = createContext<SnapshotContextValue>({
  data: null, at: null, loading: true, stale: false, refresh: () => {}, streamStatus: 'connecting',
});

// ─── Provider ─────────────────────────────────────────────────────────────────

export function SnapshotProvider({ children }: { children: ReactNode }) {
  const { data: rawData, at, loading, stale, refresh, streamStatus } = useLabStream();
  // Cast from the hook's generic Record type to the typed SnapshotSections
  const data = rawData as SnapshotSections | null;
  return (
    <SnapshotContext.Provider value={{ data, at, loading, stale, refresh, streamStatus }}>
      {children}
    </SnapshotContext.Provider>
  );
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

/** Returns the full snapshot or a specific section. */
export function useSnapshot(): SnapshotContextValue;
export function useSnapshot<K extends keyof SnapshotSections>(section: K): { data: SnapshotSections[K]; at: number | null; loading: boolean; refresh: () => void };
export function useSnapshot<K extends keyof SnapshotSections>(section?: K) {
  const ctx = useContext(SnapshotContext);
  if (!section) return ctx;
  return { data: ctx.data ? ctx.data[section] : null, at: ctx.at, loading: ctx.loading, refresh: ctx.refresh };
}
