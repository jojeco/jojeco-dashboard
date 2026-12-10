/**
 * v4 ServiceHealthSummary — counts by host, tap → ServiceGroupDetailModal.
 * DESIGN.md: no 3-equal-cards rows, surface contrast separates, edge-stripes for status.
 * Data: labHostServices (host-grouped 22-service registry, Phase C1).
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSnapshot } from '../../hooks/useSnapshot';
import { Panel, PanelTitle, Mono, EmptyState, Skeleton } from './Primitives';
import { ServiceGroupDetailModal } from './ServiceGroupDetailModal';
import { cn } from '../lib/utils';
import type { LabHostServicesGroup } from '../../hooks/useSnapshot';

export function ServiceHealthSummary({ className }: { className?: string }) {
  const { data, loading } = useSnapshot('labHostServices');
  const navigate = useNavigate();

  const [selectedGroup, setSelectedGroup] = useState<LabHostServicesGroup | null>(null);

  const groups = data?.groups ?? [];
  const all = groups.flatMap(g => g.services);
  const totalServices = all.length;
  const totalDown = all.filter(s => !s.online).length;
  // Section may lag its first SSE emit (30s TTL) — treat null as still loading,
  // only show the empty state when the section actually arrived empty.
  const waiting = loading || data == null;

  return (
    <>
      <Panel className={cn('p-4', className)}>
        <div className="flex items-center justify-between mb-3">
          <PanelTitle>Services</PanelTitle>
          <button
            onClick={() => navigate('/v4/services')}
            className="text-[0.75rem] font-medium"
            style={{ background: 'none', border: 'none', color: 'var(--v4-amber)', cursor: 'pointer', padding: 0 }}
          >
            All →
          </button>
        </div>

        {waiting ? (
          <div className="flex flex-col gap-2">
            {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-8 w-full" />)}
          </div>
        ) : totalServices === 0 ? (
          <EmptyState message="No service data" action="Check API connectivity" />
        ) : (
          <>
            {/* Summary line */}
            <div className="flex items-center gap-3 mb-3">
              <Mono
                className="text-[1.125rem] font-semibold"
                style={{ color: totalDown > 0 ? 'var(--v4-fault)' : 'var(--v4-nominal)' }}
              >
                {totalServices - totalDown}/{totalServices}
              </Mono>
              <span className="text-[0.75rem]" style={{ color: 'var(--v4-readout)' }}>
                {totalDown > 0 ? `${totalDown} down` : 'all up'}
              </span>
            </div>

            {/* Desktop ≥1280: every service as a status chip, grouped per host.
                Chip / host header → same group modal (restart etc. live there). */}
            <div className="v5-desk-only flex-col gap-3">
              {groups.map(g => {
                const downN = g.services.filter(s => !s.online).length;
                return (
                  <div key={g.host} className="flex flex-col gap-1.5">
                    <button
                      onClick={() => setSelectedGroup(g)}
                      className="flex items-center gap-2 text-left"
                      style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                    >
                      <span className="font-mono uppercase text-[0.625rem]" style={{ color: 'var(--v4-readout)', letterSpacing: '0.08em' }}>
                        {g.host}
                      </span>
                      <span className="flex-1" style={{ height: 1, background: 'var(--v4-hairline)', opacity: 0.6 }} aria-hidden />
                      <Mono className="text-[0.6875rem]" style={{ color: downN ? 'var(--v4-fault)' : 'var(--v4-nominal)' }}>
                        {g.services.length - downN}/{g.services.length}
                      </Mono>
                    </button>
                    <div className="grid gap-1" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))' }}>
                      {g.services.map(s => (
                        <button
                          key={s.id}
                          onClick={() => setSelectedGroup(g)}
                          title={`${s.label}${s.port ? ` :${s.port}` : ''} — ${s.online ? 'up' : 'DOWN'}`}
                          className="flex items-center gap-1.5 px-2 rounded-[0.375rem] text-left v4-tile min-w-0"
                          style={{
                            height: 28,
                            border: 'none',
                            cursor: 'pointer',
                            background: s.online ? 'var(--v4-well)' : 'color-mix(in srgb, var(--v4-fault) 14%, var(--v4-well))',
                            transition: 'background 400ms',
                          }}
                        >
                          <span
                            className="rounded-full shrink-0"
                            style={{ width: 6, height: 6, background: s.online ? 'var(--v4-nominal)' : 'var(--v4-fault)' }}
                            aria-hidden
                          />
                          <span className="flex-1 truncate text-[0.75rem]" style={{ color: s.online ? 'var(--v4-signal)' : 'var(--v4-fault)' }}>
                            {s.label}
                          </span>
                          <Mono trace className="text-[0.5625rem] shrink-0">
                            {s.online ? (s.responseTime != null ? `${Math.round(s.responseTime)}ms` : '') : 'DOWN'}
                          </Mono>
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Host rows (mobile / <1280) */}
            <div className="v5-mob-only flex flex-col gap-1 v4-stagger">
              {groups.map(g => {
                const down = g.services.filter(s => !s.online);
                const hasDown = down.length > 0;
                return (
                  <button
                    key={g.host}
                    onClick={() => setSelectedGroup(g)}
                    className="flex items-center justify-between px-3 py-2 rounded-[0.5rem] v4-tile w-full text-left"
                    style={{
                      background: 'var(--v4-well)',
                      boxShadow: `inset 2px 0 0 ${hasDown ? 'var(--v4-fault)' : 'var(--v4-nominal)'}`,
                      minHeight: 44,
                      cursor: 'pointer',
                      border: 'none',
                    }}
                  >
                    <span className="flex flex-col min-w-0">
                      <span
                        className="text-[0.8125rem] font-medium uppercase tracking-wide"
                        style={{ color: 'var(--v4-readout)' }}
                      >
                        {g.host}
                      </span>
                      {hasDown && (
                        <span className="text-[0.6875rem] truncate" style={{ color: 'var(--v4-fault)' }}>
                          {down.map(s => s.label).join(', ')}
                        </span>
                      )}
                    </span>
                    <Mono
                      className="text-[0.8125rem]"
                      style={{ color: hasDown ? 'var(--v4-fault)' : 'var(--v4-nominal)' }}
                    >
                      {g.services.length - down.length}/{g.services.length}
                    </Mono>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </Panel>

      {/* ── Service group detail modal ─────────────────────────────── */}
      <ServiceGroupDetailModal
        group={selectedGroup}
        open={selectedGroup !== null}
        onClose={() => setSelectedGroup(null)}
      />
    </>
  );
}
