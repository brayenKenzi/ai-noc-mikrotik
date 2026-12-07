import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { DEFAULT_ROUTERS } from '../src/inventory.js';
import { ApprovalGateStore } from '../src/approvalStore.js';
import { AiMemoryStore } from '../src/aiMemoryStore.js';
import { getGeminiModelCandidates } from '../src/antigravityBridge.js';
import { NmsToolSuite, summarizeOnuOpticalHistory } from '../src/nmsTools.js';
import {
  SPV_GEMINI_TOOL_DECLARATIONS,
  executeSpvAgentTool,
  resolveRouterByQuery,
} from '../src/spvAgentTools.js';

describe('SPV Gemini Agent Tools, Model Selector & HITL Proposals', () => {
  const liveFleet = DEFAULT_ROUTERS.map((r) => ({ ...r, simulated: false }));

  it('orders preferred Gemini model first, includes live fallbacks, and drops deprecated 2.5-flash', () => {
    const c1 = getGeminiModelCandidates('gemini-3.5-flash');
    assert.equal(c1[0], 'gemini-3.5-flash');
    assert.ok(c1.includes('gemini-3-flash-preview'));
    assert.ok(c1.includes('gemini-3.1-flash-lite'));
    assert.ok(c1.includes('gemini-flash-lite-latest'));
    assert.equal(c1.includes('gemini-2.5-flash'), false);

    // Deduplicates if preferred is already in the fallback list
    const c2 = getGeminiModelCandidates('gemini-3-flash-preview');
    assert.equal(c2.filter((m) => m === 'gemini-3-flash-preview').length, 1);
  });

  it('resolves natural Indonesian site names cleanly and exposes tool declarations', () => {
    assert.ok(SPV_GEMINI_TOOL_DECLARATIONS.length >= 18);
    const toolNames = SPV_GEMINI_TOOL_DECLARATIONS.map((t) => t.name);
    assert.ok(toolNames.includes('run_traceroute'));
    assert.ok(toolNames.includes('whois_ip_lookup'));
    assert.ok(toolNames.includes('dns_lookup'));
    assert.ok(toolNames.includes('inspect_router_interfaces'));
    assert.ok(toolNames.includes('inspect_router_arp_dhcp'));
    assert.ok(toolNames.includes('inspect_router_logs'));
    assert.ok(toolNames.includes('inspect_top_queues'));
    assert.ok(toolNames.includes('inspect_mangle_hits'));
    assert.ok(toolNames.includes('inspect_olt_health_alarms'));
    assert.ok(toolNames.includes('inspect_onu_optical_customer'));
    assert.ok(toolNames.includes('inspect_genieacs_wifi'));
    assert.ok(toolNames.includes('propose_nms_modem_action'));
    assert.equal(resolveRouterByQuery('lolan', liveFleet)?.id, 'rb750-dn-lolan');
    assert.equal(resolveRouterByQuery('bango', liveFleet)?.id, 'rb750-dn-bangomolunow');
    assert.equal(resolveRouterByQuery('kotobangon', liveFleet)?.id, 'rb750-qairen');
    assert.equal(resolveRouterByQuery('ccr', liveFleet)?.id, 'ccr-momonet-pusat');
    assert.equal(resolveRouterByQuery('core', liveFleet)?.id, 'core-mongkonai');
    assert.equal(resolveRouterByQuery('crs mongkonai', liveFleet)?.id, 'crs-backbone-01');
  });

  it('proposes HITL approval ticket instead of auto-executing writes and enforces anti-lockout', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spv-tools-hitl-'));
    const store = new ApprovalGateStore(path.join(tmpDir, 'approvals.json'), 30);
    await store.init();

    const deps = {
      routers: liveFleet,
      resolveSecret: () => 'dummy-secret',
      logsByRouter: new Map(),
      approvalStore: store,
      nocServerIp: '10.10.10.7',
      pingThresholds: { warnMs: 80, critMs: 140, lossCritPct: 40 },
    };

    const res = (await executeSpvAgentTool(
      'propose_router_action',
      {
        router: 'lolan',
        actionType: 'RESET_PPPOE_SESSION',
        params: { username: 'budi_pppoe' },
        reason: 'Sesi PPPoE nyangkut minta di-reset admin',
      },
      deps,
    )) as { status: string; ticketId: string; previewCommand: string };

    assert.equal(res.status, 'PENDING_APPROVAL');
    assert.ok(res.ticketId);
    assert.ok(res.previewCommand.includes('budi_pppoe'));
    const saved = store.getById(res.ticketId);
    assert.equal(saved?.status, 'PENDING');

    // Anti-lockout guardrail: blocking NOC server IP must throw
    await assert.rejects(
      () =>
        executeSpvAgentTool(
          'propose_router_action',
          {
            router: 'core',
            actionType: 'ADD_FIREWALL_BLOCKLIST',
            params: { ip: '10.10.10.7', list: 'AI_NOC_BLOCKLIST', timeout: '1h' },
            reason: 'Test block',
          },
          deps,
        ),
      /Security Guardrail/i,
    );

    const unknown = (await executeSpvAgentTool('drop_database', { router: 'core' }, deps)) as { error: string };
    assert.ok(unknown.error.includes('tidak dikenal'));
  });

  it('executes OLT optical inspection, weak RX scan, 24h RX summary, and per-channel conversation memory', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spv-nms-tools-'));
    const store = new ApprovalGateStore(path.join(tmpDir, 'approvals.json'), 30);
    await store.init();

    const hist = summarizeOnuOpticalHistory({
      client: { observation: { offline_since: null } },
      history: [{ rx: -15.2 }, { rx: -16.8 }, { rx: -15.4 }],
    });
    assert.equal(hist.minRxDbm, -16.8);
    assert.equal(hist.maxRxDbm, -15.2);
    assert.equal(hist.sampleCount, 3);

    const mockClient = {
      isConfigured: true,
      getOlts: async () => [
        {
          name: 'MOCIL - MONGONDOW',
          host: '192.168.0.97',
          liveOk: true,
          rows: [
            { index: '1.1.1', name: 'BARBER PIT', mac: '94:BF:80:17:40:9B', status: 'Online', rx: -15.44, rxDrop: 0 },
            { index: '1.1.2', name: 'RUMAH LEMAH', mac: 'AA:BB:CC:11:22:33', status: 'Online', rx: -27.3, rxDrop: 1 },
          ],
        },
      ],
      getAlarms: async () => [{ kind: 'rx_drop', title: 'RUMAH LEMAH RX -27.3', until: null }],
      searchOnus: async () => [
        {
          oltName: 'MOCIL - MONGONDOW',
          oltHost: '192.168.0.97',
          oltLiveOk: true,
          onu: { index: '1.1.1', name: 'BARBER PIT', mac: '94:BF:80:17:40:9B', status: 'Online', rx: -15.44, rxDrop: 0 },
        },
      ],
      getGenieAcsDevice: async () => ({
        found: true,
        device: { manufacturer: 'ZTE', productClass: 'F663NV3A', serialNumber: 'ZTEG123', ssid: 'MOMO WIFI', activeClientsCount: 3 },
      }),
      getOnuDetail: async () => ({
        client: { observation: { offline_since: null } },
        history: [{ rx: -15.5 }, { rx: -15.44 }],
      }),
    };

    const nmsSuite = new NmsToolSuite(mockClient as never);
    const deps = {
      routers: liveFleet,
      resolveSecret: () => 'dummy',
      logsByRouter: new Map(),
      approvalStore: store,
      nocServerIp: '10.10.10.7',
      pingThresholds: { warnMs: 80, critMs: 140, lossCritPct: 40 },
      nmsTools: nmsSuite,
      actor: 'WhatsApp (Kenzi)',
    };

    const oltHealth = (await executeSpvAgentTool('inspect_olt_health_alarms', { weakRxThresholdDbm: -25 }, deps)) as {
      weakOpticalOnus: { totalWeakCount: number; items: { name: string; rxDbm: number }[] };
    };
    assert.equal(oltHealth.weakOpticalOnus.totalWeakCount, 1);
    assert.equal(oltHealth.weakOpticalOnus.items[0]?.name, 'RUMAH LEMAH');

    const onuRes = (await executeSpvAgentTool('inspect_onu_optical_customer', { query: 'BARBER PIT' }, deps)) as {
      matchesCount: number;
      primaryMatchOpticalHistory24h: { minRxDbm: number; sampleCount: number };
      items: { rxDbm: number }[];
    };
    assert.equal(onuRes.matchesCount, 1);
    assert.equal(onuRes.items[0]?.rxDbm, -15.44);
    assert.equal(onuRes.primaryMatchOpticalHistory24h.sampleCount, 2);

    const wifiRes = (await executeSpvAgentTool('inspect_genieacs_wifi', { query: 'BARBER PIT' }, deps)) as {
      genieacs: { found: boolean; ssid: string; manufacturer: string; model: string; activeClientsCount: number };
    };
    assert.equal(wifiRes.genieacs.found, true);
    assert.equal(wifiRes.genieacs.ssid, 'MOMO WIFI');
    assert.equal(wifiRes.genieacs.manufacturer, 'ZTE');
    assert.equal(wifiRes.genieacs.activeClientsCount, 3);

    const mem = new AiMemoryStore(tmpDir);
    await mem.init();
    await mem.recordConversation('WhatsApp (Kenzi)', '.tracert 1.1.1.1 dari core', 'Hop 1..10 ok', 'Gemini');
    await mem.recordConversation('Telegram (Other)', '.status', 'All good', 'Gemini');
    await mem.recordConversation('WhatsApp (Kenzi)', '.whois hop ke-3', 'AS Telkom', 'Gemini');
    const waHistory = mem.getRecentTurnsForSource('WhatsApp (Kenzi)', 6);
    assert.equal(waHistory.length, 2);
    assert.equal(waHistory[0]?.question, '.tracert 1.1.1.1 dari core');
  });
});
