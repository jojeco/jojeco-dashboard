/**
 * ActivityFeed — desktop Home rail: newest ntfy alerts (snapshot `alerts`
 * section) merged with up/down transitions observed live this session
 * (hooks/labHistory). Real data only; "history" opens the 48h alert modal.
 */
import { useState } from 'react';
import { History } from 'lucide-react';
import { useSnapshot } from '../../hooks/useSnapshot';
import { getEvents } from '../../hooks/labHistory';
import { PanelTitle, Mono } from './Primitives';
import { AlertHistoryModal } from './AlertHistoryModal';

const MAX_ROWS = 8;

interface Row { key: string; at: number; title: string; detail?: string; color: string; observed?: boolean }

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function priorityColor(p: number): string {
  if (p >= 5) return 'var(--v4-fault)';
  if (p >= 4) return 'var(--v4-degraded)';
  return 'var(--v4-amber)';
}

export function ActivityFeed() {
  const { data: alerts } = useSnapshot('alerts');
  const [historyOpen, setHistoryOpen] = useState(false);

  const rows: Row[] = [
    ...getEvents().map((e, i) => ({
      key: `ev-${e.at}-${i}`,
      at: e.at,
      title: e.text,
      color: e.kind === 'up' ? 'var(--v4-nominal)' : 'var(--v4-fault)',
      observed: true,
    })),
    ...(Array.isArray(alerts) ? alerts : []).map(a => ({
      key: a.id,
      at: a.time * 1000, // ntfy time is unix seconds
      title: a.title ?? a.message,
      detail: a.title ? a.message : undefined,
      color: priorityColor(a.priority),
    })),
  ].sort((a, b) => b.at - a.at).slice(0, MAX_ROWS);

  return (
    <section className="rounded-[var(--v4-tile-r)] overflow-hidden flex flex-col" style={{ background: 'var(--v4-console)' }}>
      <div className="flex items-center justify-between px-3 py-2" style={{ minHeight: 36 }}>
        <PanelTitle>Activity</PanelTitle>
        <button
          onClick={() => setHistoryOpen(true)}
          className="flex items-center gap-1 font-mono text-[0.6875rem]"
          style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--v4-amber)', padding: 0 }}
        >
          <History size={11} /> history
        </button>
      </div>

      {rows.length === 0 ? (
        <div className="px-3 pb-3">
          <Mono trace className="text-[0.75rem]">Quiet — no alerts in the last 48h</Mono>
        </div>
      ) : (
        <ul className="flex flex-col pb-1">
          {rows.map(r => (
            <li
              key={r.key}
              className={Date.now() - r.at < 20_000 ? 'v5-flash flex items-start gap-2.5 px-3 py-1.5' : 'flex items-start gap-2.5 px-3 py-1.5'}
            >
              <Mono trace className="text-[0.625rem] shrink-0 pt-[3px] text-right" style={{ width: 24 }}>{ago(r.at)}</Mono>
              <span className="rounded-full shrink-0 mt-[6px]" style={{ width: 6, height: 6, background: r.color }} aria-hidden />
              <span className="flex flex-col min-w-0 flex-1">
                <span className="text-[0.75rem] truncate" style={{ color: 'var(--v4-signal)' }} title={r.title}>
                  {r.title}
                  {r.observed && (
                    <span className="font-mono text-[0.5rem] uppercase ml-1.5 px-1 rounded-sm align-middle" style={{ color: 'var(--v4-trace)', background: 'var(--v4-well)', letterSpacing: '0.06em' }}>
                      seen live
                    </span>
                  )}
                </span>
                {r.detail && (
                  <span className="text-[0.6875rem] truncate" style={{ color: 'var(--v4-readout)' }} title={r.detail}>{r.detail}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      <AlertHistoryModal open={historyOpen} onClose={() => setHistoryOpen(false)} />
    </section>
  );
}
