/**
 * v5 Home — content-sized command center (desktop redesign 2026-12).
 *
 * Mobile / <1280: single stack — hosts → services → downloads → gaming → storage
 *   (unchanged order; the column divs flatten).
 * ≥1280: 7/5 two columns — [hosts, services] | [downloads, gaming, activity, storage].
 * ≥2200: three columns — [hosts, storage] | [services] | [downloads, gaming, activity].
 * No viewport lock: panels size to content, idle panels collapse to strips,
 * the page scrolls instead of panels growing inner scrollbars.
 * Data: SSE snapshot (hosts/services/gaming/alerts) + REST polling for downloads.
 */
import { useEffect, useMemo, useState } from 'react';
import { useSnapshot } from '../../hooks/useSnapshot';
import type { Machine } from '../../hooks/useSnapshot';
import { HostDetailModal } from '../components/HostDetailModal';
import { HostTileDPanel, HostTileDSkeleton } from '../components/HostTileD';
import { ServiceHealthSummary } from '../components/ServiceHealthSummary';
import { StoragePanel } from '../components/StoragePanel';
import { GamingGlance } from '../components/GamingGlance';
import { AlertStrip } from '../components/AlertStrip';
import { LiveDownloadsPanel } from '../components/LiveDownloadsPanel';
import { ActivityFeed } from '../components/ActivityFeed';
import { LocalModelsPanel } from '../components/LocalModelsPanel';

function useMediaQuery(q: string): boolean {
  const [match, setMatch] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const mql = window.matchMedia(q);
    const on = () => setMatch(mql.matches);
    on();
    mql.addEventListener('change', on);
    return () => mql.removeEventListener('change', on);
  }, [q]);
  return match;
}

const PRIORITY_IDS = ['CT100', 'S1', 'S2', 'S3', 'MacMini', 'macmini', 's1', 's2', 's3', 'ct100'];
const PERSONAL_IDS = ['jopc', 'macbook', 'jomac', 'ainspc'];

function sortMachines(machines: Machine[]): Machine[] {
  return [...machines].sort((a, b) => {
    const ai = PRIORITY_IDS.findIndex(p => p.toLowerCase() === a.id.toLowerCase() || p.toLowerCase() === a.name.toLowerCase());
    const bi = PRIORITY_IDS.findIndex(p => p.toLowerCase() === b.id.toLowerCase() || p.toLowerCase() === b.name.toLowerCase());
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.name.localeCompare(b.name);
  });
}

export default function HomePageV5() {
  const { data, loading } = useSnapshot('lab');
  const machines = useMemo(() => sortMachines(data?.machines ?? []), [data]);
  const [selectedMachine, setSelectedMachine] = useState<Machine | null>(null);
  const desktop = useMediaQuery('(min-width: 1280px)');
  const wide = useMediaQuery('(min-width: 2200px)');

  const hosts = (
    <div className="v5-panel" key="hosts">
      {loading
        ? <HostTileDSkeleton />
        : <HostTileDPanel machines={machines} onClickMachine={setSelectedMachine} secondaryIds={PERSONAL_IDS} />}
    </div>
  );
  const services = <div className="v5-panel" key="services"><ServiceHealthSummary /></div>;
  const downloads = <LiveDownloadsPanel key="downloads" />;
  const gaming = <GamingGlance key="gaming" />;
  // Activity feed is desktop-only (keeps the phone stack exactly as before).
  const activity = desktop ? <ActivityFeed key="activity" /> : null;
  const storage = <div className="v5-panel" key="storage"><StoragePanel /></div>;
  const localModels = <div className="v5-panel" key="local-models"><LocalModelsPanel compact /></div>;

  const columns = wide
    ? [[hosts, storage], [services, localModels], [downloads, gaming, activity]]
    : [[hosts, services], [localModels, downloads, gaming, activity, storage]];

  return (
    <>
      {/* Alert strip — full width above the grid, auto-height, hidden when clear */}
      <AlertStrip />

      <div className={wide ? 'v5-home-grid v5-home-grid--wide' : 'v5-home-grid'}>
        {columns.map((col, i) => <div className="v5-col" key={i}>{col}</div>)}
      </div>

      <HostDetailModal
        machine={selectedMachine}
        open={selectedMachine !== null}
        onClose={() => setSelectedMachine(null)}
      />
    </>
  );
}
