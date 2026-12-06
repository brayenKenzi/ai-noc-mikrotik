import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { DEFAULT_ROUTERS } from '../src/inventory.js';
import {
  SpvLearningEngine,
  findPrimaryCmkInterface,
  isProactiveQuietHour,
} from '../src/spvLearningEngine.js';
import { composeSpvProactiveInsightReport } from '../src/spvReportComposer.js';
import type { RouterTelemetry, SfpOpticalMetric, SyslogEntry } from '../src/types.js';

function makeTelemetry(
  routerId: string,
  overrides: Partial<RouterTelemetry> = {},
): RouterTelemetry {
  return {
    routerId,
    reachable: true,
    polledAt: new Date().toISOString(),
    uptime: '1d2h',
    version: '6.49.8',
    boardName: 'RB750Gr3',
    cpuLoadPercent: 25,
    memoryUsedPercent: 30,
    temperatureC: 42,
    voltageV: 24,
    activePppoeCount: 50,
    activeHotspotCount: 20,
    hotspotHostCount: 30,
    dhcpLeaseCount: 20,
    bgpPeersEstablished: 0,
    bgpPeersTotal: 0,
    interfaces: [],
    status: 'healthy',
    ...overrides,
  };
}

function makeSfp(rxPowerDbm: number, health: SfpOpticalMetric['health'] = 'ok'): SfpOpticalMetric {
  return {
    name: 'sfp1-MONGKONAI',
    running: true,
    rxPowerDbm,
    txPowerDbm: -3.2,
    temperatureC: 39,
    voltageV: 3.3,
    vendor: 'OEM',
    health,
  };
}

describe('SPV Autonomous Learning Engine & Anti-Spam WA Guardrails', () => {
  it('requires 3 consecutive high-CPU observations before raising a proactive finding', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spv-learn-cpu-'));
    const engine = new SpvLearningEngine(tmpDir, { observeIntervalMs: 0 });
    await engine.init();

    const router = { ...DEFAULT_ROUTERS[5]!, simulated: false };
    const logs = new Map<string, readonly SyslogEntry[]>();
    const dayTime = new Date(2026, 11, 6, 10, 0, 0);

    // Sample 1 & 2 high CPU: still considered transient -> 0 findings
    for (let i = 0; i < 2; i++) {
      const tMap = new Map([[router.id, makeTelemetry(router.id, { cpuLoadPercent: 84 })]]);
      await engine.observeFleet([router], tMap, logs, dayTime, true);
      assert.equal(engine.getCurrentFindings().length, 0);
    }

    // Sample 3 high CPU: confirmed sustained saturation
    await engine.observeFleet(
      [router],
      new Map([[router.id, makeTelemetry(router.id, { cpuLoadPercent: 85 })]]),
      logs,
      dayTime,
      true,
    );
    const findings = engine.getCurrentFindings();
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.key, `cpu_saturation:${router.id}`);
    assert.equal(findings[0]?.streak, 3);

    // Returns to normal CPU -> clears streak & finding
    await engine.observeFleet(
      [router],
      new Map([[router.id, makeTelemetry(router.id, { cpuLoadPercent: 32 })]]),
      logs,
      dayTime,
      true,
    );
    assert.equal(engine.getCurrentFindings().length, 0);
  });

  it('learns healthy SFP baseline (-15 dBm) and detects gradual attenuation drift (-21.2 dBm)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spv-learn-sfp-'));
    const engine = new SpvLearningEngine(tmpDir, { observeIntervalMs: 0 });
    await engine.init();

    const router = { ...DEFAULT_ROUTERS[1]!, simulated: false };
    const logs = new Map<string, readonly SyslogEntry[]>();
    const t0 = new Date(2026, 11, 6, 11, 0, 0);

    // Establish -15 dBm baseline
    await engine.observeFleet(
      [router],
      new Map([[router.id, makeTelemetry(router.id, { sfpOptics: [makeSfp(-15.0, 'ok')] })]]),
      logs,
      t0,
      true,
    );

    // Drift to -21.2 dBm across 3 consecutive samples
    for (let i = 0; i < 3; i++) {
      await engine.observeFleet(
        [router],
        new Map([[router.id, makeTelemetry(router.id, { sfpOptics: [makeSfp(-21.2, 'ok')] })]]),
        logs,
        t0,
        true,
      );
    }

    const findings = engine.getCurrentFindings();
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.category, 'sfp');
    assert.equal(findings[0]?.key, `sfp_drift:${router.id}:sfp1-MONGKONAI`);
    assert.ok(findings[0]?.title.includes('6.2 dB'));
  });

  it('enforces quiet hours, 6h per-key cooldown, 2h global gap, and 3/day cap with persistence', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spv-learn-antispam-'));
    const engine = new SpvLearningEngine(tmpDir, { observeIntervalMs: 0 });
    await engine.init();

    const r1 = { ...DEFAULT_ROUTERS[5]!, simulated: false };
    const r2 = { ...DEFAULT_ROUTERS[6]!, simulated: false };
    const r3 = { ...DEFAULT_ROUTERS[7]!, simulated: false };
    const r4 = { ...DEFAULT_ROUTERS[8]!, simulated: false };
    const logs = new Map<string, readonly SyslogEntry[]>();

    const confirmCpu = async (r: typeof r1, when: Date) => {
      for (let i = 0; i < 3; i++) {
        await engine.observeFleet(
          [r1, r2, r3, r4],
          new Map([
            [r1.id, makeTelemetry(r1.id, { cpuLoadPercent: r.id === r1.id ? 85 : 20 })],
            [r2.id, makeTelemetry(r2.id, { cpuLoadPercent: r.id === r2.id ? 85 : 20 })],
            [r3.id, makeTelemetry(r3.id, { cpuLoadPercent: r.id === r3.id ? 85 : 20 })],
            [r4.id, makeTelemetry(r4.id, { cpuLoadPercent: r.id === r4.id ? 85 : 20 })],
          ]),
          logs,
          when,
          true,
        );
      }
    };

    // 1. Quiet hours (02:00) suppresses WA dispatch even when finding is confirmed
    assert.equal(isProactiveQuietHour(new Date(2026, 11, 6, 2, 0, 0)), true);
    await confirmCpu(r1, new Date(2026, 11, 6, 2, 0, 0));
    assert.equal(engine.getCurrentFindings().length, 1);
    assert.equal(engine.selectDispatchableFindings(new Date(2026, 11, 6, 2, 0, 0)).length, 0);

    // 2. Daytime (08:00) dispatches digest #1 for r1
    const d0800 = new Date(2026, 11, 6, 8, 0, 0);
    const batch1 = engine.selectDispatchableFindings(d0800);
    assert.equal(batch1.length, 1);
    await engine.markDispatched(batch1.map((f) => f.key), d0800);

    // 3. Same key 3h later (11:00) is blocked by 6h per-key cooldown, AND global 2h gap blocks new r2 at 09:00
    await confirmCpu(r2, new Date(2026, 11, 6, 9, 0, 0));
    assert.equal(engine.selectDispatchableFindings(new Date(2026, 11, 6, 9, 0, 0)).length, 0);

    // 4. At 10:30 (2.5h after 08:00), r2 is allowed -> digest #2
    const d1030 = new Date(2026, 11, 6, 10, 30, 0);
    const batch2 = engine.selectDispatchableFindings(d1030);
    assert.equal(batch2.length, 1);
    assert.equal(batch2[0]?.key, `cpu_saturation:${r2.id}`);
    await engine.markDispatched(batch2.map((f) => f.key), d1030);

    // 5. At 13:00, r3 is allowed -> digest #3 (daily cap = 3 reached)
    await confirmCpu(r3, new Date(2026, 11, 6, 13, 0, 0));
    const d1300 = new Date(2026, 11, 6, 13, 0, 0);
    const batch3 = engine.selectDispatchableFindings(d1300);
    assert.equal(batch3.length, 1);
    await engine.markDispatched(batch3.map((f) => f.key), d1300);

    // 6. Reload from disk: 4th finding at 16:00 same day MUST be blocked by 3/day cap
    const reloaded = new SpvLearningEngine(tmpDir, { observeIntervalMs: 0 });
    await reloaded.init();
    for (let i = 0; i < 3; i++) {
      await reloaded.observeFleet(
        [r4],
        new Map([[r4.id, makeTelemetry(r4.id, { cpuLoadPercent: 86 })]]),
        logs,
        new Date(2026, 11, 6, 16, 0, 0),
        true,
      );
    }
    assert.equal(reloaded.getCurrentFindings().length, 1);
    assert.equal(reloaded.selectDispatchableFindings(new Date(2026, 11, 6, 16, 0, 0)).length, 0);

    // 7. Next calendar day at 08:00 resets daily quota -> allowed again
    const nextDay = new Date(2026, 11, 7, 8, 0, 0);
    const nextDayBatch = reloaded.selectDispatchableFindings(nextDay);
    assert.equal(nextDayBatch.length, 1);
  });

  it('composes clean plain-text Indonesian proactive insight report without markdown stars or hashes', async () => {
    const text = await composeSpvProactiveInsightReport({
      useAiConclusion: false,
      findings: [
        {
          key: 'sfp_drift:crs-backbone-01:sfp1',
          category: 'sfp',
          severity: 'warning',
          routerId: 'crs-backbone-01',
          routerName: 'CRS Mongkonai',
          agentName: 'CRS MONGKONAI',
          title: 'Redaman optik CRS Mongkonai sfp1 turun 3.5 dB',
          detail: 'RX turun ke -21.5 dBm dari baseline sehat -18.0 dBm selama 3 pemeriksaan.',
          recommendation: 'Jadwalkan pembersihan konektor FO sfp1 sebelum putus.',
          firstObservedAt: new Date().toISOString(),
          streak: 3,
        },
      ],
    });
    assert.ok(text.includes('TEMUAN PROAKTIF SPV AI'));
    assert.ok(text.includes('CRS Mongkonai'));
    assert.ok(!text.includes('*'));
    assert.ok(!text.includes('#'));
  });

  it('learns CMK primary uplink traffic and triggers immediate alerts on 500 Mbps ceiling saturation and total drop', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spv-learn-cmk-'));
    const engine = new SpvLearningEngine(tmpDir, { observeIntervalMs: 0, cmkSaturationCapMbps: 500 });
    await engine.init();

    const coreRouter = { ...DEFAULT_ROUTERS[2]!, simulated: false, dutyRole: 'core_vlan_watchdog' as const };
    const branchRouter = { ...DEFAULT_ROUTERS[6]!, simulated: false };

    // 1. Primary resolver matches vlan2000-CMK on CORE and ignores branch standby VPN named CMK
    const coreIfs = [
      { name: 'vlan2000-CMK', running: true, disabled: false, rxMbps: 350, txMbps: 35 },
      { name: 'ether1-METRO CMK', running: true, disabled: false, rxMbps: 360, txMbps: 40 },
    ];
    const branchIfs = [{ name: 'CMK', running: true, disabled: false, rxMbps: 500, txMbps: 100 }];
    assert.equal(findPrimaryCmkInterface(coreRouter, coreIfs)?.name, 'vlan2000-CMK');
    assert.equal(findPrimaryCmkInterface(branchRouter, branchIfs), null);

    // 2. Establish healthy live CMK traffic (350 Mbps RX / 35 Mbps TX)
    const dayTime = new Date(2026, 11, 6, 19, 30, 0);
    assert.equal(
      engine.evaluateCmkRealtime(coreRouter, makeTelemetry(coreRouter.id, { interfaces: coreIfs }), dayTime, true).length,
      0,
    );

    // 3. 500 Mbps ceiling saturation: polls 1..4 do not fire yet; poll 5 fires `saturated` once; poll 6 does not spam
    const satIfs = [{ name: 'vlan2000-CMK', running: true, disabled: false, rxMbps: 488, txMbps: 42 }];
    for (let i = 0; i < 4; i++) {
      const evs = engine.evaluateCmkRealtime(
        coreRouter,
        makeTelemetry(coreRouter.id, { interfaces: satIfs }),
        dayTime,
        true,
      );
      assert.equal(evs.length, 0);
    }
    const evSat5 = engine.evaluateCmkRealtime(
      coreRouter,
      makeTelemetry(coreRouter.id, { interfaces: satIfs }),
      dayTime,
      true,
    );
    assert.equal(evSat5.length, 1);
    assert.equal(evSat5[0]?.kind, 'saturated');
    assert.ok(engine.getActiveCmkAlerts(coreRouter.id).some((a) => a.includes('500M')));
    // Poll 6 while still saturated must NOT re-emit
    assert.equal(
      engine.evaluateCmkRealtime(coreRouter, makeTelemetry(coreRouter.id, { interfaces: satIfs }), dayTime, true).length,
      0,
    );

    // Recovers after 3 consecutive polls <= 420 Mbps
    const calmIfs = [{ name: 'vlan2000-CMK', running: true, disabled: false, rxMbps: 340, txMbps: 25 }];
    for (let i = 0; i < 2; i++) {
      assert.equal(
        engine.evaluateCmkRealtime(coreRouter, makeTelemetry(coreRouter.id, { interfaces: calmIfs }), dayTime, true).length,
        0,
      );
    }
    const evSatRec = engine.evaluateCmkRealtime(
      coreRouter,
      makeTelemetry(coreRouter.id, { interfaces: calmIfs }),
      dayTime,
      true,
    );
    assert.equal(evSatRec.length, 1);
    assert.equal(evSatRec[0]?.kind, 'recovered');
    assert.equal(engine.getActiveCmkAlerts(coreRouter.id).length, 0);

    // 4. Total drop (<= 2 Mbps) fires 24/7 even at 02:30 night time on 3rd consecutive poll & recovers >= 10 Mbps
    const nightTime = new Date(2026, 11, 7, 2, 30, 0);
    const deadIfs = [{ name: 'vlan2000-CMK', running: true, disabled: false, rxMbps: 0.4, txMbps: 0.2 }];
    for (let i = 0; i < 2; i++) {
      assert.equal(
        engine.evaluateCmkRealtime(coreRouter, makeTelemetry(coreRouter.id, { interfaces: deadIfs }), nightTime, true).length,
        0,
      );
    }
    const evDrop3 = engine.evaluateCmkRealtime(
      coreRouter,
      makeTelemetry(coreRouter.id, { interfaces: deadIfs }),
      nightTime,
      true,
    );
    assert.equal(evDrop3.length, 1);
    assert.equal(evDrop3[0]?.kind, 'total_drop');
    assert.ok(engine.getActiveCmkAlerts(coreRouter.id).some((a) => a.includes('DROP TOTAL')));

    // Recover after 3 polls >= 10 Mbps
    for (let i = 0; i < 2; i++) {
      assert.equal(
        engine.evaluateCmkRealtime(coreRouter, makeTelemetry(coreRouter.id, { interfaces: calmIfs }), nightTime, true).length,
        0,
      );
    }
    const evDropRec = engine.evaluateCmkRealtime(
      coreRouter,
      makeTelemetry(coreRouter.id, { interfaces: calmIfs }),
      nightTime,
      true,
    );
    assert.equal(evDropRec.length, 1);
    assert.equal(evDropRec[0]?.kind, 'recovered');

    // 5. Persist & reload CMK profile
    await engine.flush(nightTime);
    const reloaded = new SpvLearningEngine(tmpDir, { observeIntervalMs: 0 });
    await reloaded.init();
    const ctx = reloaded.buildChatKnowledgeContext(dayTime);
    assert.ok(ctx.cmkTrafficProfile);
    assert.equal(ctx.cmkTrafficProfile?.interfaceName, 'vlan2000-CMK');
    assert.equal(ctx.cmkTrafficProfile?.saturationCapMbps, 500);
    assert.ok((ctx.cmkTrafficProfile?.peakRxMbps ?? 0) >= 488);
  });
});
