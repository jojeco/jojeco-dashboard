/**
 * Physical USB drive fleet — static reference built from the FINAL fleet plan
 * (memory: project_usb_drive_plan / project_recovery_usb_plan, confirmed 2026-09-01,
 * build status last verified over SSH 2026-09-02). Drives are not attached to the
 * lab, so on-disk contents below are the PLAN, not a live scan.
 */
import { Panel, PanelTitle, StatusChip } from './Primitives';

type Build = 'built' | 'not built' | 'reserve';
interface Drive {
  label: string; tape?: string; hw: string; format: string;
  role: string; holds: string; use: string; build: Build; note?: string;
}

const FLASH: Drive[] = [
  { label: 'JO-DIAG', tape: '#e5484d', hw: 'Kingston 128GB', format: 'Ventoy + 4GB file-backed persistence',
    role: 'Client field diagnostics ONLY — no personal data, ever.',
    holds: 'HBCD_PE-style tools, Clonezilla, GParted, MemTest86, JoCheck in persistence. Planned: pccheck/ folder (same tool as Diagnostics tab).',
    use: 'Running Windows PC: open pccheck\\RUN-WINDOWS.cmd, then import results\\*.json on the PC Check tab. Dead PC: boot Ventoy, pick a tool.',
    build: 'built' },
  { label: 'JO-MOBILE', tape: '#30a46c', hw: 'Kingston 128GB', format: 'Ventoy + persistence',
    role: "Jordan's personal portable OS — Ubuntu Desktop, maybe Kali/Parrot for security coursework.",
    holds: 'Personal live OS images + persistence.',
    use: 'Never plug into a client PC. Kept physically separate from JO-DIAG on purpose.', build: 'built' },
  { label: 'JO-INFRA', tape: '#3e63dd', hw: 'Kingston 128GB', format: 'Ventoy, no persistence',
    role: "Wipe-and-install media for Jordan's OWN servers.",
    holds: 'Proxmox VE, Ubuntu Server, Debian installers.',
    use: 'Stays near the servers. Never used on client machines — it installs, it does not repair.', build: 'built' },
  { label: 'JO-VAULT', tape: '#111113', hw: 'Kingston 128GB', format: 'Single exFAT partition (NOT Ventoy)',
    role: 'Disaster-recovery vault (house-burns-down tier).',
    holds: 'Portable KeePassXC + vault + DR_RUNBOOK.md (per dr-drive-plan-2026-08-23).',
    use: 'Must live OFFSITE; only comes back for a full rebuild.', build: 'built',
    note: 'Was still attached to Server 1 at the 2026-09-02 check. Confirm it actually went offsite.' },
];

const RECOVERY: Drive[] = [
  { label: 'USB-S1-REC', hw: 'SATA SSD in USB enclosure', format: 'WinRE boot + NTFS data',
    role: 'Always attached to Server 1.',
    holds: 'S1-Base.wim (~20GB), nightly Minecraft/Vintage Story world-save deltas, exported scheduled-task XMLs.',
    use: 'Boot WinRE → restore from F:\\WindowsImageBackup over SATA (~9 min). GDrive copy only if F: is gone too (1.5–3.5 h).',
    build: 'not built', note: 'Needs SSD + enclosure purchase.' },
  { label: 'USB-S2-REC', hw: 'SATA SSD in USB enclosure', format: 'Proxmox installer + ext4 data',
    role: 'Always attached to Server 2 — protects CT100.',
    holds: 'Weekly vzdump of CT100 (~25GB) + nightly /opt + SQLite deltas.',
    use: 'Install Proxmox (~3 min) → pct restore 100 (~5 min).',
    build: 'not built', note: 'The 256GB SK hynix NVMe from S2 was REJECTED: SMART FAILED, 96% used. Retire it, never reuse.' },
  { label: 'USB-S4-REC', hw: 'SATA SSD in USB enclosure', format: 'Proxmox installer + ext4 data',
    role: 'Always attached to Server 4 — protects the vault box orchestration, not its data.',
    holds: 'Nightly vzdump of the small containers (<1GB total).',
    use: 'Install Proxmox → bootstrap-s4.sh.', build: 'not built', note: 'Needs SSD + enclosure purchase.' },
];

const SPECIAL: Drive[] = [
  { label: 'JO-INSTALL', hw: 'ADATA 14.5GB', format: 'Rufus Windows installer',
    role: 'Windows 11 install media.', holds: 'boot/efi/sources/setup.exe.', use: 'Boot to install Windows.', build: 'built' },
  { label: 'JO-SPARE', hw: 'Samsung 29.9GB (ex HBCD_PE)', format: 'Labeled spare',
    role: 'Reserve — no assigned role.', holds: '—', use: 'Grab when a new role comes up.', build: 'reserve' },
  { label: 'JO-MACOS', hw: 'Samsung 29.9GB (ex "Ventoy")', format: 'macOS createinstallmedia',
    role: 'macOS install / recovery media.', holds: 'macOS installer.',
    use: 'Must be built ON a Mac (JoMac): sudo createinstallmedia --volume /Volumes/JO-MACOS.', build: 'not built' },
];

const LEVEL = { built: 'nominal', 'not built': 'degraded', reserve: 'standby' } as const;

function DriveCard({ d }: { d: Drive }) {
  return (
    <div className="rounded-[0.75rem] p-4 flex flex-col gap-2" style={{ background: 'var(--v4-well)' }}>
      <div className="flex items-center gap-2 flex-wrap">
        {d.tape && <span aria-label="tape colour" className="inline-block rounded-sm" style={{ width: 10, height: 18, background: d.tape, boxShadow: '0 0 0 1px rgba(255,255,255,0.08)' }} />}
        <span className="font-mono font-semibold text-[0.95rem]" style={{ color: 'var(--v4-signal)' }}>{d.label}</span>
        <StatusChip level={LEVEL[d.build]} label={d.build} className="ml-auto" />
      </div>
      <div className="text-[0.75rem] font-mono" style={{ color: 'var(--v4-trace)' }}>{d.hw} · {d.format}</div>
      <p className="text-[0.85rem]" style={{ color: 'var(--v4-signal)' }}>{d.role}</p>
      <p className="text-[0.8rem]" style={{ color: 'var(--v4-readout)' }}><b>Holds:</b> {d.holds}</p>
      <p className="text-[0.8rem]" style={{ color: 'var(--v4-readout)' }}><b>Use:</b> {d.use}</p>
      {d.note && <p className="text-[0.8rem]" style={{ color: 'var(--v4-degraded)' }}>{d.note}</p>}
    </div>
  );
}

function Group({ title, drives }: { title: string; drives: Drive[] }) {
  return (
    <Panel className="p-4 sm:p-5 flex flex-col gap-3">
      <PanelTitle>{title}</PanelTitle>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{drives.map(d => <DriveCard key={d.label} d={d} />)}</div>
    </Panel>
  );
}

export function UsbFleet() {
  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-[0.75rem] p-3 text-[0.8rem]" style={{ background: 'color-mix(in srgb, var(--v4-degraded) 12%, transparent)', color: 'var(--v4-degraded)' }}>
        From the fleet plan (confirmed 2026-09-01, build status checked 2026-09-02). Drive contents have NOT been
        re-checked since. Plug each drive in and confirm before relying on it.
      </div>
      <Group title="Field kit — Kingston 128GB flash (read-mostly)" drives={FLASH} />
      <Group title="Recovery — SSD in enclosure, always attached" drives={RECOVERY} />
      <Group title="Special-purpose (existing drives)" drives={SPECIAL} />
      <Panel className="p-4 sm:p-5 text-[0.8rem] flex flex-col gap-1" style={{ color: 'var(--v4-readout)' }}>
        <PanelTitle>Anti-confusion rules</PanelTitle>
        <p>1. Colour tape on each drive tail matches the swatch above.</p>
        <p>2. Volume labels ALL CAPS, max 11 chars (FAT32/exFAT limit).</p>
        <p>3. Every Ventoy drive gets its own ventoy.json theme with its name in huge text on the boot menu, so you know which stick you booted before picking an ISO.</p>
      </Panel>
    </div>
  );
}
