import { useEffect, useRef, useState } from 'react';
import { BrainCircuit, Clock3, Cpu, Gauge, Thermometer, Zap } from 'lucide-react';
import { useSnapshot } from '../../hooks/useSnapshot';
import type { LocalModel, LocalModelNode, LocalModelsSection } from '../../hooks/useSnapshot';
import { api } from '../../services/api';
import { Panel, PanelTitle, Mono, StatusChip, Skeleton, Hairline } from './Primitives';
import { fmtBytes, fmtPct } from '../lib/utils';

function formatExpiry(value: string | null): string | null {
  if (!value) return null;
  const seconds = Math.max(0, Math.round((new Date(value).getTime() - Date.now()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

function ModelSplit({ model }: { model: LocalModel }) {
  const total = model.size ?? ((model.sizeVram ?? 0) + (model.sizeCpu ?? 0));
  const vram = model.sizeVram ?? 0;
  const vramPct = total > 0 ? Math.min(100, (vram / total) * 100) : 0;
  const cpuPct = total > 0 ? 100 - vramPct : 0;
  return (
    <div className="flex flex-col gap-1.5 min-w-0">
      <div className="flex items-center justify-between gap-2 min-w-0">
        <Mono className="text-[0.6875rem] truncate" style={{ color: 'var(--v4-amber)' }}>{model.name}</Mono>
        {model.context != null && <Mono trace className="text-[0.625rem] shrink-0">ctx {model.context.toLocaleString()}</Mono>}
      </div>
      <div className="h-1.5 rounded-full overflow-hidden flex" title={`${fmtBytes(vram)} VRAM · ${fmtBytes(model.sizeCpu ?? 0)} CPU`}>
        <span style={{ width: `${vramPct}%`, background: 'var(--v4-amber)' }} />
        <span style={{ width: `${cpuPct}%`, background: model.sizeCpu ? 'var(--v4-degraded)' : 'var(--v4-hairline)' }} />
      </div>
      <div className="flex items-center justify-between gap-2 text-[0.625rem]">
        <span style={{ color: 'var(--v4-amber)' }}>VRAM {fmtBytes(vram)}</span>
        <span style={{ color: model.sizeCpu ? 'var(--v4-degraded)' : 'var(--v4-trace)' }}>CPU {fmtBytes(model.sizeCpu ?? 0)}</span>
        {formatExpiry(model.expiresAt) && <span className="flex items-center gap-1" style={{ color: 'var(--v4-trace)' }}><Clock3 size={10} /> {formatExpiry(model.expiresAt)}</span>}
      </div>
    </div>
  );
}

function NodeCard({ node, compact }: { node: LocalModelNode; compact: boolean }) {
  const level = node.state === 'online' ? 'nominal' : node.state === 'asleep' ? 'standby' : 'fault';
  const label = node.state === 'online' ? 'ONLINE' : node.state === 'asleep' ? 'ASLEEP' : 'OFFLINE';
  return (
    <article className="rounded-[0.75rem] p-3 min-w-0" style={{ background: 'var(--v4-raised)', borderLeft: `2px solid var(--v4-${level === 'nominal' ? 'nominal' : level === 'fault' ? 'fault' : 'standby'})` }}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-medium text-[0.8125rem] truncate" style={{ color: 'var(--v4-signal)' }}>{node.name}</span>
            <StatusChip level={level} label={label} className="shrink-0" />
          </div>
          <div className="text-[0.6875rem] truncate mt-0.5" style={{ color: 'var(--v4-trace)' }}>{node.role}</div>
        </div>
        <Mono trace className="text-[0.625rem] shrink-0">{node.installedModelCount} installed</Mono>
      </div>

      {node.state === 'online' && (
        <>
          {!compact && <div className="flex items-center gap-3 mt-3 text-[0.625rem]" style={{ color: 'var(--v4-readout)' }}>
            <span className="flex items-center gap-1"><Cpu size={11} /> CPU {fmtPct(node.cpu)}</span>
            <span>RAM {fmtPct(node.memory?.percent)}</span>
            {node.gpu && <span className="flex items-center gap-1"><Gauge size={11} /> GPU {fmtPct(node.gpu.utilization)}</span>}
            {node.gpu?.temperature != null && <span className="flex items-center gap-1"><Thermometer size={11} /> {node.gpu.temperature.toFixed(0)}°</span>}
          </div>}
          {node.models.length > 0 ? (
            <div className="flex flex-col gap-2 mt-3">
              {node.models.slice(0, compact ? 1 : undefined).map(model => <ModelSplit key={model.name} model={model} />)}
              {compact && node.models.length > 1 && <Mono trace className="text-[0.625rem]">+{node.models.length - 1} loaded</Mono>}
            </div>
          ) : (
            <div className="mt-3 text-[0.6875rem]" style={{ color: 'var(--v4-trace)' }}>No model loaded · ready</div>
          )}
        </>
      )}
      {node.state === 'asleep' && <div className="mt-3 text-[0.6875rem]" style={{ color: 'var(--v4-trace)' }}>Wakes on demand · not an error</div>}
      {node.state === 'offline' && <div className="mt-3 text-[0.6875rem]" style={{ color: 'var(--v4-fault)' }}>Ollama unavailable</div>}
    </article>
  );
}

export function LocalModelsPanel({ compact = false }: { compact?: boolean }) {
  const { data: snapshotData, loading } = useSnapshot('localModels');
  const [data, setData] = useState<LocalModelsSection | null>(snapshotData);
  const [visible, setVisible] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => { if (snapshotData) setData(snapshotData); }, [snapshotData]);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: '160px' });
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    const refresh = async () => {
      if (document.visibilityState !== 'visible') return;
      try { const next = await api.get<LocalModelsSection>('/lab/local-models'); if (!stopped) setData(next); } catch {}
    };
    const timer = window.setInterval(refresh, 10_000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [visible]);

  const nodes = data?.nodes ?? [];
  const shown = nodes;
  return (
    <div ref={rootRef}>
      <Panel className="p-4">
        <div className="flex items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2"><BrainCircuit size={14} style={{ color: 'var(--v4-trace)' }} /><PanelTitle>Local models</PanelTitle></div>
          <div className="flex items-center gap-2"><Zap size={12} style={{ color: 'var(--v4-trace)' }} /><Mono trace className="text-[0.625rem]">10s · {data?.checkedAt ? new Date(data.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}</Mono></div>
        </div>
        {loading && nodes.length === 0 ? <div className="grid gap-2 sm:grid-cols-2">{[1, 2].map(i => <Skeleton key={i} className="h-24 w-full" />)}</div> : (
          <div className={`grid gap-2 ${compact ? '' : 'sm:grid-cols-2'}`} style={{ gridTemplateColumns: compact ? 'repeat(auto-fit, minmax(210px, 1fr))' : undefined }}>
            {shown.map(node => <NodeCard key={node.id} node={node} compact={compact} />)}
          </div>
        )}
        {data?.throughput && data.throughput.length > 0 && (
          <>
            <Hairline className="my-3" />
            <div className="text-[0.6875rem]" style={{ color: 'var(--v4-readout)' }}>LiteLLM · last hour</div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1">
              {data.throughput.map(row => <Mono key={row.model} trace className="text-[0.625rem]">{row.model} · {row.requestsPerMinute.toFixed(1)} req/m · {row.tokensPerMinute.toFixed(0)} tok/m</Mono>)}
            </div>
          </>
        )}
      </Panel>
    </div>
  );
}
