/**
 * Diagnostics — "PC Manager" for lab/family machines. Runs the pccheck tool
 * (/opt/jojeco-agent/scripts/pccheck, same files as the JO-DIAG USB) over SSH,
 * shows results, imports USB-produced result files. Second tab: USB drive fleet.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Stethoscope, Play, Gauge, Upload, Loader2 } from 'lucide-react';
import { Panel, PanelTitle, PageTitle, StatusChip, Button, Mono, EmptyState } from '../components/Primitives';
import { UsbFleet } from '../components/UsbFleet';
import { api } from '../../services/api';

type Status = 'PASS' | 'WARN' | 'FAIL' | 'INFO' | 'ERROR';
interface Job { state: 'running' | 'done' | 'error'; bench?: boolean; startedAt: number; error?: string; resultId?: string }
interface Machine { id: string; label: string; os: string; ip: string; job: Job | null }
interface ResultRow { id: string; machine: string; source: string; hostname: string; os: string; method: string; overall: Status; generated_at: string }
interface Check { id: string; name: string; status: Status; summary: string }
interface Doc {
  overall: Status; method: string; generated_at: string; error?: string; _source?: string;
  host: { hostname: string; os: string; model?: string; cpu?: string; cores?: number; threads?: number; ram_gb?: number; gpus?: string[] };
  checks: Check[];
  benchmarks: { disk: { target: string; write_mbps: number | null; read_mbps: number | null; note?: string } | null; cpu: { single_score: number; multi_score?: number; unit: string } | null };
}

const LEVEL = { PASS: 'nominal', WARN: 'degraded', FAIL: 'fault', ERROR: 'fault', INFO: 'standby' } as const;
const when = (s: string) => new Date(s).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function ResultDetail({ id }: { id: string }) {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { setDoc(null); api.get<Doc>(`/pccheck/results/${id}`).then(setDoc).catch(e => setErr(e.message)); }, [id]);
  if (err) return <EmptyState message={err} />;
  if (!doc) return <Loader2 className="animate-spin" size={18} style={{ color: 'var(--v4-trace)' }} />;
  const h = doc.host, b = doc.benchmarks;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2 flex-wrap">
        <StatusChip level={LEVEL[doc.overall]} label={doc.overall} />
        <span className="font-semibold" style={{ color: 'var(--v4-signal)' }}>{h.hostname}</span>
        <Mono trace className="text-[0.75rem]">{when(doc.generated_at)} · {doc.method} · {doc._source}</Mono>
      </div>
      {doc.error && <p className="text-[0.85rem]" style={{ color: 'var(--v4-fault)' }}>{doc.error}</p>}
      <p className="text-[0.8rem]" style={{ color: 'var(--v4-readout)' }}>
        {[h.model, h.os, h.cpu && `${h.cpu} (${h.cores}c/${h.threads}t)`, h.ram_gb && `${h.ram_gb} GB RAM`, ...(h.gpus || [])].filter(Boolean).join(' · ')}
      </p>
      <div className="flex flex-col gap-1.5">
        {doc.checks.map(c => (
          <div key={c.id} className="flex items-start gap-2 rounded-[0.5rem] px-3 py-2" style={{ background: 'var(--v4-well)' }}>
            <StatusChip level={LEVEL[c.status]} label={c.status} className="shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-[0.85rem] font-medium" style={{ color: 'var(--v4-signal)' }}>{c.name}</div>
              <div className="text-[0.78rem] break-words" style={{ color: 'var(--v4-readout)' }}>{c.summary}</div>
            </div>
          </div>
        ))}
      </div>
      {(b?.disk || b?.cpu) && (
        <div className="grid grid-cols-2 gap-2">
          {b.disk && <div className="rounded-[0.5rem] p-3" style={{ background: 'var(--v4-well)' }}>
            <div className="text-[0.7rem] uppercase tracking-wide" style={{ color: 'var(--v4-trace)' }}>Disk write</div>
            <Mono className="text-[1.1rem]">{b.disk.write_mbps ?? '—'} MB/s</Mono>
            {b.disk.read_mbps != null && <div className="text-[0.72rem]" style={{ color: 'var(--v4-trace)' }}>read {b.disk.read_mbps} MB/s (cached)</div>}
          </div>}
          {b.cpu && <div className="rounded-[0.5rem] p-3" style={{ background: 'var(--v4-well)' }}>
            <div className="text-[0.7rem] uppercase tracking-wide" style={{ color: 'var(--v4-trace)' }}>CPU score</div>
            <Mono className="text-[1.1rem]">{b.cpu.single_score}{b.cpu.multi_score ? ` / ${b.cpu.multi_score}` : ''}</Mono>
            <div className="text-[0.72rem]" style={{ color: 'var(--v4-trace)' }}>{b.cpu.unit}</div>
          </div>}
        </div>
      )}
    </div>
  );
}

function PcCheck() {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [results, setResults] = useState<ResultRow[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const [m, r] = await Promise.all([api.get<Machine[]>('/pccheck/machines'), api.get<ResultRow[]>('/pccheck/results')]);
    setMachines(m); setResults(r);
    setSelected(s => s ?? r[0]?.id ?? null);
  }, []);
  useEffect(() => { load().catch(e => setMsg(e.message)); }, [load]);
  const running = machines.some(m => m.job?.state === 'running');
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => load().catch(() => {}), 4000);
    return () => clearInterval(t);
  }, [running, load]);

  const run = async (id: string, bench: boolean) => {
    setMsg('');
    try { await api.post(`/pccheck/run/${id}`, { bench }); await load(); } catch (e) { setMsg((e as Error).message); }
  };
  const onImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]; if (!f) return;
    try {
      const { id } = await api.post<{ id: string }>('/pccheck/import', JSON.parse((await f.text()).replace(/^﻿/, '')));
      await load(); setSelected(id); setMsg(`Imported ${f.name}`);
    } catch (err) { setMsg(`Import failed: ${(err as Error).message}`); }
    if (fileRef.current) fileRef.current.value = '';
  };
  const latest = (id: string) => results.find(r => r.machine === id);

  return (
    <div className="flex flex-col gap-4">
      {msg && <p className="text-[0.8rem]" style={{ color: 'var(--v4-readout)' }}>{msg}</p>}
      <Panel className="p-4 sm:p-5 flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <PanelTitle>Lab machines</PanelTitle>
          <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" id="pccheck-import" onChange={onImport} />
          <label htmlFor="pccheck-import" className="ml-auto inline-flex items-center gap-1.5 cursor-pointer rounded-[0.5rem] px-3 py-1.5 text-[0.8rem]" style={{ background: 'var(--v4-raised)', color: 'var(--v4-signal)' }}>
            <Upload size={14} /> Import USB result
          </label>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          {machines.map(m => {
            const last = latest(m.id), job = m.job;
            return (
              <div key={m.id} className="rounded-[0.75rem] p-3 flex flex-col gap-2" style={{ background: 'var(--v4-well)' }}>
                <div className="flex items-center gap-2">
                  <span className="font-medium text-[0.9rem]" style={{ color: 'var(--v4-signal)' }}>{m.label}</span>
                  {last && <StatusChip level={LEVEL[last.overall]} label={last.overall} className="ml-auto" />}
                </div>
                <Mono trace className="text-[0.72rem]">{m.os} · {m.ip}{last ? ` · last ${when(last.generated_at)}` : ''}</Mono>
                {job?.state === 'running' && <span className="text-[0.75rem] inline-flex items-center gap-1" style={{ color: 'var(--v4-amber)' }}><Loader2 size={12} className="animate-spin" /> running{job.bench ? ' + bench' : ''}…</span>}
                {job?.state === 'error' && <span className="text-[0.75rem] break-words" style={{ color: 'var(--v4-fault)' }}>{job.error}</span>}
                <div className="flex gap-2">
                  <Button variant="secondary" className="flex-1 px-2 py-1.5 text-[0.8rem]" disabled={job?.state === 'running'} onClick={() => run(m.id, false)}><Play size={14} /> Check</Button>
                  {m.os === 'windows' && <Button variant="secondary" className="flex-1 px-2 py-1.5 text-[0.8rem]" disabled={job?.state === 'running'} onClick={() => run(m.id, true)}><Gauge size={14} /> + Bench</Button>}
                </div>
              </div>
            );
          })}
        </div>
        <p className="text-[0.72rem]" style={{ color: 'var(--v4-trace)' }}>
          Changes nothing on the target. Windows: PowerShell over SSH; + Bench adds a 256MB temp-file write and a 3s CPU loop. Linux/macOS: JoCheck modules (need python3 + psutil), always include ~10s of quick CPU/RAM/disk benches. JoPc/JoMac: only run with Jordan's OK.
        </p>
      </Panel>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
        <Panel className="p-4 sm:p-5 flex flex-col gap-2">
          <PanelTitle>Results</PanelTitle>
          {!results.length && <EmptyState message="No results yet" action="Run a check or import a USB result file" />}
          {results.slice(0, 40).map(r => (
            <button key={r.id} onClick={() => setSelected(r.id)} className="text-left flex items-center gap-2 rounded-[0.5rem] px-3 py-2 transition-colors"
              style={{ background: selected === r.id ? 'var(--v4-raised)' : 'var(--v4-well)' }}>
              <StatusChip level={LEVEL[r.overall]} label={r.overall} className="shrink-0" />
              <span className="text-[0.85rem] truncate" style={{ color: 'var(--v4-signal)' }}>{r.hostname}</span>
              <Mono trace className="ml-auto text-[0.72rem] shrink-0">{r.source === 'usb-import' ? 'USB · ' : ''}{when(r.generated_at)}</Mono>
            </button>
          ))}
        </Panel>
        <Panel className="p-4 sm:p-5">
          {selected ? <ResultDetail id={selected} /> : <EmptyState message="Select a result" />}
        </Panel>
      </div>
    </div>
  );
}

export default function DiagnosticsPage() {
  const [tab, setTab] = useState<'pc' | 'usb'>('pc');
  return (
    <div className="flex flex-col gap-4 max-w-7xl mx-auto w-full pb-12">
      <div className="flex items-center gap-3 flex-wrap">
        <Stethoscope size={22} style={{ color: 'var(--v4-trace)' }} />
        <PageTitle>Diagnostics</PageTitle>
        <div className="ml-auto flex rounded-[0.5rem] p-0.5" style={{ background: 'var(--v4-well)' }}>
          {(['pc', 'usb'] as const).map(t => (
            <button key={t} onClick={() => setTab(t)} className="px-3 py-1.5 rounded-[0.4rem] text-[0.8rem] font-medium"
              style={{ background: tab === t ? 'var(--v4-raised)' : 'transparent', color: tab === t ? 'var(--v4-signal)' : 'var(--v4-readout)' }}>
              {t === 'pc' ? 'PC Check' : 'USB Fleet'}
            </button>
          ))}
        </div>
      </div>
      {tab === 'pc' ? <PcCheck /> : <UsbFleet />}
    </div>
  );
}
