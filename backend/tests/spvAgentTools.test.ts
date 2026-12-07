import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { DEFAULT_ROUTERS } from '../src/inventory.js';
import { ApprovalGateStore } from '../src/approvalStore.js';
import { getGeminiModelCandidates } from '../src/antigravityBridge.js';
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
    assert.ok(SPV_GEMINI_TOOL_DECLARATIONS.length >= 12);
    const toolNames = SPV_GEMINI_TOOL_DECLARATIONS.map((t) => t.name);
    assert.ok(toolNames.includes('run_traceroute'));
    assert.ok(toolNames.includes('whois_ip_lookup'));
    assert.ok(toolNames.includes('dns_lookup'));
    assert.ok(toolNames.includes('inspect_router_interfaces'));
    assert.ok(toolNames.includes('inspect_router_arp_dhcp'));
    assert.ok(toolNames.includes('inspect_router_logs'));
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
});
