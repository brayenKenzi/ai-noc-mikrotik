import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { DEFAULT_ROUTERS } from '../src/inventory.js';
import { ApprovalGateStore } from '../src/approvalStore.js';
import { executeSpvAgentTool } from '../src/spvAgentTools.js';
import {
  isPrivateOrReservedIp,
  normalizeDiagnosticHost,
  parseMikrotikQueueRateMbps,
  parseMikrotikTracerouteRows,
  runWhoisIpLookup,
} from '../src/nocDiagnostics.js';

describe('NOC Equipment Diagnostics (Traceroute, WHOIS/ASN SSRF Guard, DNS)', () => {
  it('parses only the final highest .section from RouterOS v6/v7 /tool/traceroute output', () => {
    const sampleRows: Record<string, string>[] = [
      { '.section': '0', address: '172.16.50.1', loss: '0', avg: '3.7', last: '3.7', status: '' },
      { '.section': '0', address: '', loss: '100', last: 'timeout', status: '' },
      { '.section': '1', address: '172.16.50.1', loss: '0', avg: '3.5', last: '3.5', status: '' },
      { '.section': '1', address: '165.101.125.102', loss: '0', avg: '4.1', last: '4.1', status: '' },
      { '.section': '1', address: '', loss: '100', last: 'timeout', status: '' },
      { '.section': '1', address: '1.1.1.1', loss: '0', avg: '39.4', last: '39.4', status: '' },
    ];

    const hops = parseMikrotikTracerouteRows(sampleRows);
    assert.equal(hops.length, 4);
    assert.deepEqual(hops[0], { hop: 1, address: '172.16.50.1', avgMs: 3.5, lossPct: 0, last: '3.5', status: '' });
    assert.deepEqual(hops[2], { hop: 3, address: '*', avgMs: null, lossPct: 100, last: 'timeout', status: '' });
    assert.deepEqual(hops[3], { hop: 4, address: '1.1.1.1', avgMs: 39.4, lossPct: 0, last: '39.4', status: '' });
  });

  it('blocks private, loopback, CGNAT, and reserved IPs while allowing public IPs', async () => {
    assert.equal(isPrivateOrReservedIp('10.0.1.1'), true);
    assert.equal(isPrivateOrReservedIp('192.168.10.1'), true);
    assert.equal(isPrivateOrReservedIp('172.16.50.1'), true);
    assert.equal(isPrivateOrReservedIp('172.31.255.1'), true);
    assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
    assert.equal(isPrivateOrReservedIp('100.64.0.1'), true);
    assert.equal(isPrivateOrReservedIp('::1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:192.168.1.1'), true);

    assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);
    assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
    assert.equal(isPrivateOrReservedIp('57.144.100.1'), false);
    assert.equal(isPrivateOrReservedIp('172.32.0.1'), false);

    assert.equal(normalizeDiagnosticHost('https://tiktok.com/explore?a=1'), 'tiktok.com');
    assert.equal(normalizeDiagnosticHost('36.64.254.137:443'), '36.64.254.137');

    // WHOIS must fail closed on private IPs without external network requests
    await assert.rejects(() => runWhoisIpLookup('10.10.10.7'), /lokal\/privat\/reserved/i);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'noc-diag-tools-'));
    const store = new ApprovalGateStore(path.join(tmpDir, 'approvals.json'), 30);
    await store.init();
    const res = (await executeSpvAgentTool(
      'whois_ip_lookup',
      { target: '192.168.1.1' },
      {
        routers: DEFAULT_ROUTERS,
        resolveSecret: () => '',
        logsByRouter: new Map(),
        approvalStore: store,
        nocServerIp: '10.10.10.7',
        pingThresholds: { warnMs: 80, critMs: 140, lossCritPct: 40 },
      },
    )) as { error: string };
    assert.ok(res.error.includes('privat') || res.error.includes('lokal'));
  });

  it('parses MikroTik Simple Queue rate strings (up/down bps) accurately into Mbps', () => {
    assert.deepEqual(parseMikrotikQueueRateMbps('1500000/24500000'), {
      uploadMbps: 1.5,
      downloadMbps: 24.5,
      totalMbps: 26,
    });
    assert.deepEqual(parseMikrotikQueueRateMbps('0/0'), {
      uploadMbps: 0,
      downloadMbps: 0,
      totalMbps: 0,
    });
    assert.deepEqual(parseMikrotikQueueRateMbps(undefined), {
      uploadMbps: 0,
      downloadMbps: 0,
      totalMbps: 0,
    });
  });
});
