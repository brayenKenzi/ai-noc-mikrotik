import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ROUTERS } from '../src/inventory.js';
import { LinkWatchdogEngine, isStandbyOrTunnelInterface } from '../src/linkWatchdog.js';
import {
  correlateFailoverIncidentBatch,
  evaluateRouterFailoverState,
} from '../src/failoverCorrelator.js';
import { composeSpvVerifiedIncidentReport, type VerifiedIncidentItem } from '../src/spvReportComposer.js';
import type { InterfaceMetric, OfficeAgentView, RouterDevice, RouterTelemetry } from '../src/types.js';

function makeTelemetry(
  routerId: string,
  reachable: boolean,
  interfaces: readonly InterfaceMetric[],
  extra?: Partial<RouterTelemetry>,
): RouterTelemetry {
  return {
    routerId,
    timestamp: new Date().toISOString(),
    reachable,
    uptime: reachable ? '5d10h' : 'down',
    version: '6.49.10',
    boardName: 'RB750Gr3',
    cpuLoadPercent: 18,
    memoryUsedPercent: 40,
    temperatureC: 42,
    voltageV: 24,
    activePppoeCount: 45,
    activeHotspotCount: 12,
    hotspotHostCount: 15,
    dhcpLeaseCount: 20,
    bgpPeersEstablished: 0,
    bgpPeersTotal: 0,
    interfaces,
    status: reachable ? 'healthy' : 'offline',
    ...extra,
  };
}

describe('VPN Failover Polling, Standby Backup Guard & FO Cut Correlation', () => {
  it('flags standby/VPN interfaces only when DOWN, never on 0 Mbps return after primary recovery', () => {
    assert.equal(isStandbyOrTunnelInterface('CMK'), true);
    assert.equal(isStandbyOrTunnelInterface('vlan777-WAN-LOLAN'), true);
    assert.equal(isStandbyOrTunnelInterface('bridge-WAN-LOLAN'), true);
    assert.equal(isStandbyOrTunnelInterface('ether4-STR'), true);
    assert.equal(isStandbyOrTunnelInterface('sfp5-TO LOLAN-BANGO'), false);

    const bangoRouter: RouterDevice = {
      ...DEFAULT_ROUTERS.find((r) => r.id === 'rb750-dn-bangomolunow')!,
      simulated: false,
      backupHost: '10.61.1.7',
      watchedInterfaces: ['CMK', 'vlan777-WAN-LOLAN'],
    };

    const watchdog = new LinkWatchdogEngine();
    const activeHour = new Date('2026-12-03T19:30:00+08:00');
    const busyBackup: readonly InterfaceMetric[] = [
      { name: 'CMK', running: true, disabled: false, rxMbps: 1.2, txMbps: 0.8 },
      { name: 'vlan777-WAN-LOLAN', running: true, disabled: false, rxMbps: 38.5, txMbps: 6.5 },
    ];
    for (let i = 0; i < 8; i++) {
      const res = watchdog.evaluateRouterInterfaces(bangoRouter, busyBackup, 3, undefined, activeHour);
      assert.equal(res.events.length, 0);
    }

    // Primary FO recovers -> backup WAN drops cleanly back to 0.1 Mbps: MUST NOT fire `drop`!
    const idleBackup: readonly InterfaceMetric[] = [
      { name: 'CMK', running: true, disabled: false, rxMbps: 0.05, txMbps: 0.05 },
      { name: 'vlan777-WAN-LOLAN', running: true, disabled: false, rxMbps: 0.02, txMbps: 0.01 },
    ];
    for (let i = 0; i < 8; i++) {
      const res = watchdog.evaluateRouterInterfaces(bangoRouter, idleBackup, 3, undefined, activeHour);
      assert.equal(res.events.filter((e) => e.kind === 'drop').length, 0);
    }

    // Standby tunnel CMK dies during normal day -> must warn after 3 checks!
    const deadTunnel: readonly InterfaceMetric[] = [
      { name: 'CMK', running: false, disabled: false, rxMbps: 0, txMbps: 0 },
      { name: 'vlan777-WAN-LOLAN', running: true, disabled: false, rxMbps: 0.02, txMbps: 0.01 },
    ];
    watchdog.evaluateRouterInterfaces(bangoRouter, deadTunnel, 3, undefined, activeHour);
    watchdog.evaluateRouterInterfaces(bangoRouter, deadTunnel, 3, undefined, activeHour);
    const third = watchdog.evaluateRouterInterfaces(bangoRouter, deadTunnel, 3, undefined, activeHour);
    assert.equal(third.events.length, 1);
    assert.equal(third.events[0]?.kind, 'down');
    assert.equal(third.events[0]?.interfaceName, 'CMK');
  });

  it('detects active VPN failover and consolidates upstream CRS cut into one executive SPV report', async () => {
    const rbBango: RouterDevice = {
      ...DEFAULT_ROUTERS.find((r) => r.id === 'rb750-dn-bangomolunow')!,
      name: 'RB750Gr3-DN-Bangomolunow',
      agentName: 'Damar (RB Bango)',
      host: '10.28.0.1',
      backupHost: '10.61.1.7',
      simulated: false,
    };
    const rbLolan: RouterDevice = {
      ...DEFAULT_ROUTERS.find((r) => r.id === 'rb750-dn-lolan')!,
      name: 'RB750Gr3-DN-Lolan',
      agentName: 'Tio (RB Lolan)',
      host: '10.25.0.1',
      backupHost: '10.61.1.9',
      simulated: false,
    };
    const crsBango = DEFAULT_ROUTERS.find((r) => r.id === 'crs-backbone-03')!;

    const telMap = new Map<string, RouterTelemetry>();
    telMap.set('crs-backbone-03', makeTelemetry('crs-backbone-03', false, []));
    const bangoTel = makeTelemetry(
      rbBango.id,
      true,
      [
        { name: 'ether2-MONGKONAI', running: false, disabled: false, rxMbps: 0, txMbps: 0 },
        { name: 'CMK', running: true, disabled: false, rxMbps: 0.8, txMbps: 0.4 },
        { name: 'vlan777-WAN-LOLAN', running: true, disabled: false, rxMbps: 34.2, txMbps: 5.8 },
      ],
      { connectedViaBackupVpn: true, connectedHost: '10.61.1.7', activePppoeCount: 44, activeHotspotCount: 6 },
    );
    const lolanTel = makeTelemetry(
      rbLolan.id,
      true,
      [
        { name: 'ether2-MONGKONAI', running: false, disabled: false, rxMbps: 0, txMbps: 0 },
        { name: 'CMK', running: true, disabled: false, rxMbps: 0.5, txMbps: 0.2 },
        { name: 'ether4-STR', running: true, disabled: false, rxMbps: 55.0, txMbps: 9.0 },
      ],
      { connectedViaBackupVpn: true, connectedHost: '10.61.1.9', activePppoeCount: 31, activeHotspotCount: 4 },
    );
    telMap.set(rbBango.id, bangoTel);
    telMap.set(rbLolan.id, lolanTel);

    const bangoFo = evaluateRouterFailoverState({
      router: rbBango,
      tel: bangoTel,
      allRouters: DEFAULT_ROUTERS,
      telemetryMap: telMap,
    });
    const lolanFo = evaluateRouterFailoverState({
      router: rbLolan,
      tel: lolanTel,
      allRouters: DEFAULT_ROUTERS,
      telemetryMap: telMap,
    });
    assert.equal(bangoFo.failoverActive, true);
    assert.ok(bangoFo.failoverSummary?.includes('10.61.1.7'));
    assert.ok(bangoFo.failoverSummary?.includes('vlan777-WAN-LOLAN'));
    assert.equal(lolanFo.failoverActive, true);
    assert.ok(lolanFo.failoverSummary?.includes('ether4-STR'));

    const agents: OfficeAgentView[] = [
      {
        key: rbBango.id,
        routerId: rbBango.id,
        nama: rbBango.agentName,
        tugas: rbBango.name,
        ruang: 'distribusi',
        warna: '#fff',
        x: 0,
        z: 0,
        activity: 'kerja',
        activityLabel: '🛡️ VPN FAILOVER',
        ringkasan: bangoFo.failoverSummary!,
        menunggu: [],
        mendesak: [],
        angka: [],
        routerConfig: {
          id: rbBango.id,
          name: rbBango.name,
          agentName: rbBango.agentName,
          dutyRole: 'branch_dist',
          dutyLabel: 'Distribusi',
          watchedInterfaces: [],
          trafficDropThresholdPct: 55,
          minTrafficMbps: 0,
          interfacePing: null,
          customPrompt: '',
          deviceModel: 'RB750Gr3',
          host: rbBango.host,
          backupHost: rbBango.backupHost,
          port: 8728,
          useTls: false,
          routerOsVersion: 'v6',
          role: 'branch',
          readUsername: 'noc_readonly',
          hasCustomReadPassword: false,
          simulated: false,
        },
        telemetry: { ...bangoTel, failoverActive: true, failoverSummary: bangoFo.failoverSummary },
        telemetryHistory: [],
        recentLogs: [],
        pendingApprovals: [],
        radiusTimeoutCount: 0,
        hotspotFailedLoginCount: 0,
        hotspotFailedUsers: [],
      },
    ];

    const batch: VerifiedIncidentItem[] = [
      {
        key: 'offline:crs-backbone-03',
        category: 'offline',
        routerId: crsBango.id,
        routerName: 'CRS-Bangomolunow',
        agentName: 'Bayu (CRS Bango)',
        headline: 'Router tidak terjangkau via API',
        verificationNote: 'Tes ulang Ping 172.16.10.3: RTO 100%',
        detectedAt: new Date().toISOString(),
      },
      {
        key: 'linkdown:rb750-dn-bangomolunow:ether2-MONGKONAI',
        category: 'link',
        routerId: rbBango.id,
        routerName: rbBango.name,
        agentName: rbBango.agentName,
        headline: 'Link fisik ether2-MONGKONAI pada RB750Gr3-DN-Bangomolunow PUTUS / DOWN',
        verificationNote: 'Tes ulang API memastikan ether2-MONGKONAI DOWN',
        detectedAt: new Date().toISOString(),
      },
    ];

    const { filteredIncidents, failoverNotes } = correlateFailoverIncidentBatch(batch, agents);
    assert.equal(filteredIncidents.length, 1);
    assert.equal(filteredIncidents[0]?.routerId, 'crs-backbone-03');
    assert.equal(failoverNotes.length, 1);

    const prevKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const report = await composeSpvVerifiedIncidentReport({
        incidents: filteredIncidents,
        failoverNotes,
        agents,
        topologyLinks: [],
      });
      assert.ok(report.includes('STATUS FAILOVER CABANG (TETAP ONLINE VIA VPN)'));
      assert.ok(report.includes('vlan777-WAN-LOLAN'));
      assert.ok(!report.includes('*'));
    } finally {
      if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    }
  });
});
