import { isStandbyOrTunnelInterface } from './linkWatchdog.js';
import type { VerifiedIncidentItem } from './spvReportComposer.js';
import type { OfficeAgentView, RouterDevice, RouterTelemetry } from './types.js';

export interface FailoverStatusResult {
  readonly failoverActive: boolean;
  readonly failoverSummary?: string;
}

const EXPECTED_UPSTREAM_IFACE_REGEX =
  /^(ether2-mongkonai|ether5-mongkonai|vlan3333-butik|vlan444-uro|vlan555-andika|vlan666-esi|vlan1111-pit|vlan2222-dede)$/i;

export function isExpectedMongkonaiLinkInFailover(interfaceName: string): boolean {
  return EXPECTED_UPSTREAM_IFACE_REGEX.test(interfaceName.trim());
}

/**
 * Evaluates whether a distribution branch router (such as RB Bango or RB Lolan)
 * is currently operating in VPN + Backup WAN failover mode because the primary
 * CRS Mongkonai <-> CRS Bango fiber backbone is interrupted.
 */
export function evaluateRouterFailoverState(params: {
  readonly router: RouterDevice;
  readonly tel: RouterTelemetry | null;
  readonly allRouters: readonly RouterDevice[];
  readonly telemetryMap: ReadonlyMap<string, RouterTelemetry>;
}): FailoverStatusResult {
  const { router, tel, telemetryMap } = params;
  if (!tel || !tel.reachable) {
    return { failoverActive: false };
  }

  const isManagedFailoverBranch =
    router.id === 'rb750-dn-bangomolunow' ||
    router.id === 'rb750-dn-lolan' ||
    router.id === 'rb750-qairen' ||
    Boolean(router.backupHost?.trim());

  if (!isManagedFailoverBranch) {
    return { failoverActive: false };
  }

  const crsMongkonaiTel = telemetryMap.get('crs-backbone-01');
  const isKotobangonCorridor = router.id === 'rb750-qairen' || /kotobangon|qairen/i.test(router.name);

  let isUpstreamBackboneCut = false;
  if (isKotobangonCorridor) {
    const crsKotobangonTel = telemetryMap.get('crs-backbone-02');
    const sfpKotobangon = crsMongkonaiTel?.interfaces.find((i) => /sfp.*kotobangon/i.test(i.name));
    const primaryUplinkOnBranch = tel.interfaces.find((i) => !i.disabled && /^ether5-mongkonai$/i.test(i.name));
    isUpstreamBackboneCut =
      (crsKotobangonTel !== undefined && !crsKotobangonTel.reachable) ||
      (sfpKotobangon !== undefined && !sfpKotobangon.disabled && !sfpKotobangon.running) ||
      (primaryUplinkOnBranch !== undefined && !primaryUplinkOnBranch.running);
  } else {
    const crsBangoTel = telemetryMap.get('crs-backbone-03');
    const sfp5BangoLolan = crsMongkonaiTel?.interfaces.find((i) => /sfp5.*bango|sfp5.*lolan/i.test(i.name));
    const primaryUplinkOnBranch = tel.interfaces.find(
      (i) => !i.disabled && (/^ether2-mongkonai$/i.test(i.name) || /^vlan3333-butik$/i.test(i.name)),
    );
    isUpstreamBackboneCut =
      (crsBangoTel !== undefined && !crsBangoTel.reachable) ||
      (sfp5BangoLolan !== undefined && !sfp5BangoLolan.disabled && !sfp5BangoLolan.running) ||
      (primaryUplinkOnBranch !== undefined && !primaryUplinkOnBranch.running);
  }

  const runningBackupIfaces = tel.interfaces.filter(
    (i) => !i.disabled && i.running && isStandbyOrTunnelInterface(i.name),
  );
  const hasBackupPathUp = runningBackupIfaces.length > 0;

  const failoverActive = Boolean(tel.connectedViaBackupVpn) || (hasBackupPathUp && isUpstreamBackboneCut);
  if (!failoverActive) {
    return { failoverActive: false };
  }

  // Prefer the WAN data carrier (vlan777 / bridge-WAN-LOLAN / ether1-STR / ether4-STR) for Mbps headline, fallback to CMK
  const wanCarrier =
    runningBackupIfaces.find((i) => /vlan777|bridge-wan|ether1-str|ether4-str|ether5-str|wan-lolan/i.test(i.name)) ??
    runningBackupIfaces[0];
  const backupIfName = wanCarrier?.name ?? 'CMK';
  const backupMbps = wanCarrier ? Number((wanCarrier.rxMbps + wanCarrier.txMbps).toFixed(1)) : 0;
  const vpnLabel = tel.connectedViaBackupVpn && tel.connectedHost ? tel.connectedHost : 'CMK';
  const hsCount = tel.activeHotspotCount ?? 0;

  return {
    failoverActive: true,
    failoverSummary: `ONLINE via VPN (${vpnLabel}) · Backup ${backupIfName} aktif (${backupMbps} Mbps · ${tel.activePppoeCount} PPPoE / ${hsCount} HS)`,
  };
}

/**
 * Consolidates a verified incident batch during an upstream fiber cut:
 * - Keeps upstream backbone root-cause incidents (`crs-backbone-01`, `crs-backbone-03`, `crs-backbone-04`).
 * - Suppresses redundant downstream Mongkonai VLAN/link-down alerts on reachable branches in VPN failover
 *   (only when at least one upstream incident remains in the batch so nothing important is ever dropped).
 * - Produces positive failover status lines proving customer traffic stays online via WAN Backup Lolan + VPN CMK.
 */
export function correlateFailoverIncidentBatch(
  incidents: readonly VerifiedIncidentItem[],
  agents: readonly OfficeAgentView[],
): {
  readonly filteredIncidents: readonly VerifiedIncidentItem[];
  readonly failoverNotes: readonly string[];
} {
  const activeFailoverAgents = agents.filter((a) => a.telemetry?.reachable && a.telemetry?.failoverActive);
  const failoverNotes = activeFailoverAgents.map(
    (a) => `${a.routerConfig.name} (${a.nama}): TETAP TERHUBUNG — ${a.telemetry?.failoverSummary ?? 'ONLINE via VPN Failover'}`,
  );

  const hasUpstreamBackboneIncident = incidents.some(
    (inc) =>
      inc.routerId === 'crs-backbone-01' ||
      inc.routerId === 'crs-backbone-02' ||
      inc.routerId === 'crs-backbone-03' ||
      inc.routerId === 'crs-backbone-04',
  );

  if (!hasUpstreamBackboneIncident || activeFailoverAgents.length === 0) {
    return { filteredIncidents: incidents, failoverNotes };
  }

  const failoverBranchIds = new Set(activeFailoverAgents.map((a) => a.routerId));
  const filtered = incidents.filter((inc) => {
    if (!failoverBranchIds.has(inc.routerId)) return true;
    if (inc.category !== 'link') return true;
    const lowerHead = inc.headline.toLowerCase();
    const isExpectedMongkonaiLinkNoise =
      lowerHead.includes('ether2-mongkonai') ||
      lowerHead.includes('ether5-mongkonai') ||
      lowerHead.includes('vlan3333-butik') ||
      lowerHead.includes('vlan444-uro') ||
      lowerHead.includes('vlan555-andika') ||
      lowerHead.includes('vlan666-esi') ||
      lowerHead.includes('vlan1111-pit') ||
      lowerHead.includes('vlan2222-dede');
    return !isExpectedMongkonaiLinkNoise;
  });

  return {
    filteredIncidents: filtered.length > 0 ? filtered : incidents,
    failoverNotes,
  };
}
