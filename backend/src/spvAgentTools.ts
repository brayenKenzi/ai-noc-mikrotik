import { searchCustomersAcrossFleet } from './customerLookup.js';
import { runDnsLookup, runRouterTraceroute, runWhoisIpLookup } from './nocDiagnostics.js';
import { validateAndBuildPlaybook } from './playbooks.js';
import {
  runLiveRouterPing,
  sharedRouterOsPool,
} from './poller.js';
import type { PingThresholds } from './pingMonitor.js';
import type { ApprovalGateStore } from './approvalStore.js';
import type { PlaybookActionType, RouterDevice, SyslogEntry } from './types.js';

export interface SpvAgentToolDeps {
  readonly routers: readonly RouterDevice[];
  readonly resolveSecret: (router: RouterDevice) => string;
  readonly logsByRouter: ReadonlyMap<string, readonly SyslogEntry[]>;
  readonly approvalStore: ApprovalGateStore;
  readonly nocServerIp: string;
  readonly pingThresholds: PingThresholds;
  readonly onTicketCreated?: () => void;
}

export const SPV_GEMINI_TOOL_DECLARATIONS = [
  {
    name: 'inspect_router_queues',
    description:
      'Inspeksi read-only konfigurasi Simple Queue (HTB parent, max-limit, limit-at, rate, dropped) dan Queue Type (sfq/fq-codel/pcq) pada satu router MikroTik.',
    parameters: {
      type: 'OBJECT',
      properties: {
        router: {
          type: 'STRING',
          description: 'Nama atau lokasi router (contoh: lolan, bango, kotobangon, ccr, core, crs mongkonai).',
        },
      },
      required: ['router'],
    },
  },
  {
    name: 'inspect_router_routes',
    description:
      'Inspeksi read-only daftar IP Route (gateway, routing-mark/table, distance, active, disabled, comment) pada satu router MikroTik.',
    parameters: {
      type: 'OBJECT',
      properties: {
        router: {
          type: 'STRING',
          description: 'Nama atau lokasi router (contoh: core, ccr, lolan, bango, kotobangon).',
        },
        routingMark: {
          type: 'STRING',
          description: 'Opsional filter nama routing-mark / table tertentu (misalnya FACEBOOK, TIKTOK-NEW, YOUTUBE-NEW).',
        },
      },
      required: ['router'],
    },
  },
  {
    name: 'inspect_router_firewall',
    description:
      'Inspeksi read-only aturan IP Firewall pada satu router MikroTik: mangle, raw, nat, filter, atau ringkasan jumlah address-list.',
    parameters: {
      type: 'OBJECT',
      properties: {
        router: {
          type: 'STRING',
          description: 'Nama atau lokasi router.',
        },
        section: {
          type: 'STRING',
          enum: ['mangle', 'raw', 'nat', 'filter', 'address-list'],
          description: 'Bagian firewall yang ingin diperiksa.',
        },
      },
      required: ['router', 'section'],
    },
  },
  {
    name: 'run_live_ping',
    description:
      'Jalankan /ping langsung dari dalam router MikroTik tertentu ke domain atau IPv4 tujuan untuk cek latensi dan packet loss secara real-time.',
    parameters: {
      type: 'OBJECT',
      properties: {
        router: {
          type: 'STRING',
          description: 'Nama atau lokasi router sumber ping (misal lolan, bango, kotobangon, ccr, core).',
        },
        target: {
          type: 'STRING',
          description: 'Domain atau IPv4 tujuan (contoh: facebook.com, youtube.com, tiktok.com, 1.1.1.1, 8.8.8.8).',
        },
      },
      required: ['router', 'target'],
    },
  },
  {
    name: 'run_traceroute',
    description:
      'Jalankan /tool/traceroute langsung dari dalam router MikroTik tertentu ke IP/domain tujuan untuk melacak hop jalur internet, ISP upstream, atau titik putus/lonjakan latensi.',
    parameters: {
      type: 'OBJECT',
      properties: {
        router: {
          type: 'STRING',
          description: 'Nama atau lokasi router sumber traceroute (contoh: core, ccr, lolan, bango, kotobangon).',
        },
        target: {
          type: 'STRING',
          description: 'IPv4 atau domain tujuan traceroute (contoh: 1.1.1.1, 8.8.8.8, tiktok.com, facebook.com).',
        },
        maxHops: {
          type: 'NUMBER',
          description: 'Opsional batas maksimal hop (1-20, default 15).',
        },
      },
      required: ['router', 'target'],
    },
  },
  {
    name: 'whois_ip_lookup',
    description:
      'Lookup informasi WHOIS/ASN/ISP/Negara/Kota/Reverse-PTR untuk alamat IP publik atau domain tertentu (berguna untuk identifikasi server TikTok/FB/CDN, penyerang, atau hop ISP upstream).',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: {
          type: 'STRING',
          description: 'Alamat IPv4 publik atau nama domain (contoh: 36.64.254.137, 1.1.1.1, tiktok.com).',
        },
      },
      required: ['target'],
    },
  },
  {
    name: 'dns_lookup',
    description:
      'Resolve record DNS lengkap (A, AAAA, CNAME, NS, MX, TXT) untuk sebuah nama domain untuk mengecek IP CDN, propagasi DNS, atau domain server.',
    parameters: {
      type: 'OBJECT',
      properties: {
        domain: {
          type: 'STRING',
          description: 'Nama domain (contoh: tiktok.com, facebook.com, api.momonet.id).',
        },
      },
      required: ['domain'],
    },
  },
  {
    name: 'inspect_router_interfaces',
    description:
      'Inspeksi daftar interface MikroTik beserta status running/disabled, tx/rx drop, tx/rx error, link-downs, last-link-up-time, dan comment.',
    parameters: {
      type: 'OBJECT',
      properties: {
        router: {
          type: 'STRING',
          description: 'Nama atau lokasi router target.',
        },
        filter: {
          type: 'STRING',
          description: 'Opsional kata kunci filter nama interface atau comment (misalnya sfp, vlan, ether1, PIT).',
        },
      },
      required: ['router'],
    },
  },
  {
    name: 'inspect_router_arp_dhcp',
    description:
      'Cari entri IP ARP dan DHCP Server Lease di dalam satu router MikroTik berdasarkan IP, MAC address, hostname, interface, atau comment.',
    parameters: {
      type: 'OBJECT',
      properties: {
        router: {
          type: 'STRING',
          description: 'Nama atau lokasi router target.',
        },
        query: {
          type: 'STRING',
          description: 'Potongan IP, MAC address, hostname, interface, atau comment (kosongkan untuk ringkasan 15 entri terbaru).',
        },
      },
      required: ['router'],
    },
  },
  {
    name: 'inspect_router_logs',
    description:
      'Baca log sistem langsung (/log/print) dari satu router MikroTik dengan filter kata kunci opsional (pppoe, radius, link, script, dhcp, dll).',
    parameters: {
      type: 'OBJECT',
      properties: {
        router: {
          type: 'STRING',
          description: 'Nama atau lokasi router target.',
        },
        keyword: {
          type: 'STRING',
          description: 'Opsional kata kunci filter pesan/topics log.',
        },
        limit: {
          type: 'NUMBER',
          description: 'Opsional jumlah log terbaru (1-40, default 20).',
        },
      },
      required: ['router'],
    },
  },
  {
    name: 'lookup_customer',
    description:
      'Cari status online/offline, IP, MAC, uptime, dan kegagalan login pelanggan PPPoE/Hotspot di seluruh router MikroTik.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Username, potongan nama, IP address, atau MAC pelanggan.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'propose_router_action',
    description:
      'Ajukan usulan perubahan aman (tiket Approval HITL) ke router MikroTik. TIDAK pernah langsung mengeksekusi tanpa persetujuan Admin (klik Approve atau balas SETUJU <ticketId>).',
    parameters: {
      type: 'OBJECT',
      properties: {
        router: {
          type: 'STRING',
          description: 'Nama atau lokasi router target.',
        },
        actionType: {
          type: 'STRING',
          enum: ['RESET_PPPOE_SESSION', 'ENABLE_INTERFACE', 'SWITCH_BACKUP_ROUTE', 'ADD_FIREWALL_BLOCKLIST'],
          description: 'Jenis aksi yang diperbolehkan guardrail NOC.',
        },
        params: {
          type: 'OBJECT',
          description:
            'Parameter aksi: username (untuk RESET_PPPOE_SESSION), interface (ENABLE_INTERFACE), routeComment & distance (SWITCH_BACKUP_ROUTE), atau ip, list, timeout (ADD_FIREWALL_BLOCKLIST).',
        },
        reason: {
          type: 'STRING',
          description: 'Alasan teknis singkat kenapa aksi ini diajukan.',
        },
      },
      required: ['router', 'actionType', 'params', 'reason'],
    },
  },
] as const;

/**
 * Matches a router by ID, name, agent name, or common Indonesian ISP site alias.
 */
export function resolveRouterByQuery(query: string, routers: readonly RouterDevice[]): RouterDevice | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const live = routers.filter((r) => !r.simulated);
  const pool = live.length > 0 ? live : routers;

  const exact = pool.find(
    (r) => r.id.toLowerCase() === q || r.name.toLowerCase() === q || r.agentName.toLowerCase() === q,
  );
  if (exact) return exact;

  const wantsCrs = /\bcrs\b/i.test(q);
  for (const r of pool) {
    const rName = r.name.toLowerCase();
    const rId = r.id.toLowerCase();
    const isCrs = r.deviceModel?.toLowerCase().includes('crs') || rName.startsWith('crs');
    if (wantsCrs !== isCrs && /(lolan|bango|bangomolunow|kotobangon|ktg|qairen|mongkonai)/i.test(q)) {
      continue;
    }
    if (/lolan/i.test(q) && (rName.includes('lolan') || rId.includes('lolan'))) return r;
    if (/(bango|bangomolunow)/i.test(q) && (rName.includes('bango') || rId.includes('bango'))) return r;
    if (/(kotobangon|\bktg\b|qairen)/i.test(q) && (rName.includes('kotobangon') || rId.includes('qairen'))) return r;
    if (/(ccr|momonet|pusat)/i.test(q) && r.role === 'bras') return r;
    if (/\bcore\b/i.test(q) && r.id === 'core-mongkonai') return r;
    if (/mongkonai/i.test(q) && wantsCrs && r.id === 'crs-backbone-01') return r;
    if (/mongkonai/i.test(q) && !wantsCrs && r.id === 'core-mongkonai') return r;
  }

  return pool.find((r) => r.name.toLowerCase().includes(q) || r.id.toLowerCase().includes(q)) ?? null;
}

async function queryRouterCommands(
  router: RouterDevice,
  secret: string,
  commands: readonly (readonly string[])[],
): Promise<readonly Record<string, string>[][]> {
  if (router.simulated) {
    throw new Error(`Router ${router.name} masih dalam mode SIMULASI`);
  }
  if (!secret) {
    throw new Error(`Kredensial API read-only untuk ${router.name} belum tersedia`);
  }

  const runOn = async (poolKey: string, host: string) =>
    sharedRouterOsPool.runTolerant(
      poolKey,
      {
        host,
        port: router.port,
        useTls: router.useTls,
        username: router.readUsername,
        secret,
        timeoutMs: 9000,
      },
      commands,
    );

  let outcomes;
  try {
    outcomes = await runOn(router.id, router.host);
  } catch (err) {
    const backup = router.backupHost?.trim();
    if (!backup || backup === router.host) {
      throw err;
    }
    outcomes = await runOn(`${router.id}:backup`, backup);
  }

  return outcomes.map((o) => (o.ok ? o.rows : []));
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v !== undefined && v !== null ? String(v).trim() : '';
}

export async function executeSpvAgentTool(
  name: string,
  rawArgs: Readonly<Record<string, unknown>>,
  deps: SpvAgentToolDeps,
): Promise<unknown> {
  if (name === 'lookup_customer') {
    const query = asString(rawArgs.query);
    if (query.length < 2) return { error: 'Minimal 2 karakter untuk mencari pelanggan.' };
    const result = await searchCustomersAcrossFleet({
      query,
      routers: deps.routers,
      resolveSecret: deps.resolveSecret,
      pool: sharedRouterOsPool,
      logsByRouter: deps.logsByRouter,
    });
    return {
      query: result.query,
      matchesCount: result.matches.length,
      matches: result.matches.slice(0, 10),
      relatedLogs: result.relatedLogs.slice(0, 5),
    };
  }

  if (name === 'whois_ip_lookup') {
    const target = asString(rawArgs.target);
    if (!target) return { error: 'Target IP atau domain wajib diisi.' };
    try {
      return await runWhoisIpLookup(target);
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Gagal menjalankan WHOIS IP lookup.' };
    }
  }

  if (name === 'dns_lookup') {
    const domain = asString(rawArgs.domain);
    if (!domain) return { error: 'Nama domain wajib diisi.' };
    try {
      return await runDnsLookup(domain);
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Gagal menjalankan DNS lookup.' };
    }
  }

  const routerQuery = asString(rawArgs.router);
  const router = resolveRouterByQuery(routerQuery, deps.routers);
  if (!router) {
    return { error: `Router "${routerQuery}" tidak ditemukan.` };
  }

  if (name === 'run_live_ping') {
    const target = asString(rawArgs.target);
    if (!target) return { error: 'Target ping wajib diisi.' };
    const res = await runLiveRouterPing(router, target, deps.resolveSecret(router), deps.pingThresholds, 4);
    return res;
  }

  if (name === 'run_traceroute') {
    const target = asString(rawArgs.target);
    if (!target) return { error: 'Target traceroute wajib diisi.' };
    const maxHopsRaw = typeof rawArgs.maxHops === 'number' ? rawArgs.maxHops : Number(rawArgs.maxHops);
    const maxHops = Number.isFinite(maxHopsRaw) && maxHopsRaw > 0 ? maxHopsRaw : 15;
    try {
      return await runRouterTraceroute(router, deps.resolveSecret(router), target, maxHops);
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Gagal menjalankan traceroute di router.' };
    }
  }

  if (name === 'inspect_router_interfaces') {
    const filterQ = asString(rawArgs.filter).toLowerCase();
    const [rows] = await queryRouterCommands(router, deps.resolveSecret(router), [['/interface/print']]);
    const filtered = (rows ?? []).filter((r) => {
      if (!filterQ) return true;
      const hay = `${r.name ?? ''} ${r.comment ?? ''} ${r.type ?? ''}`.toLowerCase();
      return hay.includes(filterQ);
    });
    return {
      router: router.name,
      totalMatched: filtered.length,
      interfaces: filtered.slice(0, 30).map((r) => ({
        name: r.name,
        type: r.type ?? null,
        running: r.running === 'true',
        disabled: r.disabled === 'true',
        txDrop: r['tx-drop'] ?? '0',
        rxDrop: r['rx-drop'] ?? '0',
        txError: r['tx-error'] ?? '0',
        rxError: r['rx-error'] ?? '0',
        linkDowns: r['link-downs'] ?? '0',
        lastLinkUpTime: r['last-link-up-time'] ?? null,
        comment: r.comment ?? null,
      })),
    };
  }

  if (name === 'inspect_router_arp_dhcp') {
    const query = asString(rawArgs.query).toLowerCase();
    const [arpRows, dhcpRows] = await queryRouterCommands(router, deps.resolveSecret(router), [
      ['/ip/arp/print'],
      ['/ip/dhcp-server/lease/print'],
    ]);
    const matchArp = (arpRows ?? []).filter((r) => {
      if (!query) return true;
      const hay = `${r.address ?? ''} ${r['mac-address'] ?? ''} ${r.interface ?? ''} ${r.comment ?? ''}`.toLowerCase();
      return hay.includes(query);
    });
    const matchDhcp = (dhcpRows ?? []).filter((r) => {
      if (!query) return true;
      const hay = `${r.address ?? ''} ${r['mac-address'] ?? ''} ${r['host-name'] ?? ''} ${r.server ?? ''} ${r.comment ?? ''}`.toLowerCase();
      return hay.includes(query);
    });
    return {
      router: router.name,
      query: query || '(semua)',
      arpMatchedCount: matchArp.length,
      dhcpMatchedCount: matchDhcp.length,
      arpEntries: matchArp.slice(0, 15).map((r) => ({
        address: r.address,
        mac: r['mac-address'],
        interface: r.interface,
        dynamic: r.dynamic === 'true',
        complete: r.complete === 'true',
        comment: r.comment ?? null,
      })),
      dhcpLeases: matchDhcp.slice(0, 15).map((r) => ({
        address: r.address,
        mac: r['mac-address'],
        hostName: r['host-name'] ?? null,
        server: r.server ?? null,
        status: r.status ?? null,
        expiresAfter: r['expires-after'] ?? null,
        comment: r.comment ?? null,
      })),
    };
  }

  if (name === 'inspect_router_logs') {
    const keyword = asString(rawArgs.keyword).toLowerCase();
    const rawLimit = typeof rawArgs.limit === 'number' ? rawArgs.limit : Number(rawArgs.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.max(Math.round(rawLimit), 1), 40) : 20;
    const [rows] = await queryRouterCommands(router, deps.resolveSecret(router), [['/log/print']]);
    const matched = (rows ?? []).filter((r) => {
      if (!keyword) return true;
      const hay = `${r.topics ?? ''} ${r.message ?? ''}`.toLowerCase();
      return hay.includes(keyword);
    });
    const newest = matched.slice(-limit).reverse();
    return {
      router: router.name,
      keyword: keyword || null,
      totalMatched: matched.length,
      logs: newest.map((r) => ({
        time: r.time ?? '',
        topics: r.topics ?? '',
        message: r.message ?? '',
      })),
    };
  }

  if (name === 'inspect_router_queues') {
    const [qTypes, qSimple] = await queryRouterCommands(router, deps.resolveSecret(router), [
      ['/queue/type/print'],
      ['/queue/simple/print'],
    ]);
    const staticQ = (qSimple ?? []).filter((q) => q.dynamic !== 'true');
    const dynQ = (qSimple ?? []).filter((q) => q.dynamic === 'true');
    const detached = dynQ.filter((q) => !q.parent || q.parent === 'none').length;
    const dynQueueTypes: Record<string, number> = {};
    for (const q of dynQ) {
      const qt = q.queue ?? 'unknown';
      dynQueueTypes[qt] = (dynQueueTypes[qt] ?? 0) + 1;
    }
    const defaultSmall = (qTypes ?? []).find((t) => t.name === 'default-small');
    return {
      router: router.name,
      defaultSmallKind: defaultSmall?.kind ?? null,
      dynamicUsersTotal: dynQ.length,
      detachedUsersCount: detached,
      dynamicQueueTypes: dynQueueTypes,
      staticQueues: staticQ.slice(0, 20).map((q) => ({
        name: q.name,
        parent: q.parent,
        target: q.target,
        limitAt: q['limit-at'],
        maxLimit: q['max-limit'],
        priority: q.priority,
        queue: q.queue,
        rate: q.rate,
        dropped: q.dropped,
        disabled: q.disabled,
      })),
    };
  }

  if (name === 'inspect_router_routes') {
    const markFilter = asString(rawArgs.routingMark).toLowerCase();
    const [routes] = await queryRouterCommands(router, deps.resolveSecret(router), [['/ip/route/print']]);
    const filtered = (routes ?? []).filter((r) => {
      const mark = (r['routing-mark'] ?? r['routing-table'] ?? '').toLowerCase();
      if (markFilter) return mark.includes(markFilter);
      return r['dst-address'] === '0.0.0.0/0' || Boolean(mark);
    });
    return {
      router: router.name,
      totalMatched: filtered.length,
      routes: filtered.slice(0, 35).map((r) => ({
        dst: r['dst-address'],
        gateway: r.gateway,
        routingMark: r['routing-mark'] ?? r['routing-table'] ?? 'main',
        distance: r.distance,
        active: r.active === 'true',
        disabled: r.disabled === 'true',
        checkGateway: r['check-gateway'] ?? null,
        comment: r.comment ?? null,
      })),
    };
  }

  if (name === 'inspect_router_firewall') {
    const section = asString(rawArgs.section).toLowerCase();
    if (section === 'address-list') {
      const [rows] = await queryRouterCommands(router, deps.resolveSecret(router), [['/ip/firewall/address-list/print']]);
      const counts: Record<string, { total: number; dynamic: number; disabled: number }> = {};
      for (const row of rows ?? []) {
        const list = row.list ?? 'unknown';
        const cur = counts[list] ?? { total: 0, dynamic: 0, disabled: 0 };
        cur.total += 1;
        if (row.dynamic === 'true') cur.dynamic += 1;
        if (row.disabled === 'true') cur.disabled += 1;
        counts[list] = cur;
      }
      return { router: router.name, section, addressLists: counts };
    }

    const cmdMap: Record<string, string> = {
      mangle: '/ip/firewall/mangle/print',
      raw: '/ip/firewall/raw/print',
      nat: '/ip/firewall/nat/print',
      filter: '/ip/firewall/filter/print',
    };
    const cmd = cmdMap[section];
    if (!cmd) return { error: `Section firewall "${section}" tidak dikenal. Gunakan mangle, raw, nat, filter, atau address-list.` };

    const [rows] = await queryRouterCommands(router, deps.resolveSecret(router), [[cmd]]);
    const active = (rows ?? []).filter((r) => r.disabled !== 'true');
    return {
      router: router.name,
      section,
      totalRules: (rows ?? []).length,
      activeRulesCount: active.length,
      activeRulesSample: active.slice(0, 25).map((r) => ({
        chain: r.chain,
        action: r.action,
        protocol: r.protocol ?? null,
        dstPort: r['dst-port'] ?? null,
        srcList: r['src-address-list'] ?? null,
        dstList: r['dst-address-list'] ?? null,
        newMark: r['new-routing-mark'] ?? r['new-connection-mark'] ?? r['new-packet-mark'] ?? null,
        bytes: r.bytes ?? null,
        comment: r.comment ?? null,
      })),
    };
  }

  if (name === 'propose_router_action') {
    const actionType = asString(rawArgs.actionType) as PlaybookActionType;
    const allowed: readonly PlaybookActionType[] = [
      'RESET_PPPOE_SESSION',
      'ENABLE_INTERFACE',
      'SWITCH_BACKUP_ROUTE',
      'ADD_FIREWALL_BLOCKLIST',
    ];
    if (!allowed.includes(actionType)) {
      return { error: `actionType "${actionType}" tidak diizinkan untuk usulan otomatis.` };
    }

    const rawParams =
      rawArgs.params && typeof rawArgs.params === 'object' && !Array.isArray(rawArgs.params)
        ? (rawArgs.params as Record<string, unknown>)
        : {};
    const strParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawParams)) {
      if (v !== undefined && v !== null) {
        strParams[k] = String(v).trim();
      }
    }

    const reason = asString(rawArgs.reason) || `Permintaan perubahan pada ${router.name}`;
    const built = validateAndBuildPlaybook(actionType, strParams, deps.nocServerIp);
    const { ticket, createdNew } = await deps.approvalStore.createProposalTicket(
      router,
      `Usulan SPV AI: ${reason}`,
      `Diajukan lewat konsultasi SPV AI untuk ${router.name} (${actionType}).`,
      {
        actionType,
        parameters: strParams,
        previewCommand: built.previewCommand,
        rollbackCommand: built.rollbackCommand,
        riskLevel: built.riskLevel,
      },
    );
    deps.onTicketCreated?.();

    return {
      status: 'PENDING_APPROVAL',
      createdNew,
      ticketId: ticket.id,
      routerName: router.name,
      previewCommand: built.previewCommand,
      rollbackCommand: built.rollbackCommand,
      riskLevel: built.riskLevel,
      instruction: `Beritahu Boss: tiket approval #${ticket.id} sudah dibuat dan MENUNGGU persetujuan. Bisa disetujui lewat tombol Approve di Dashboard Web atau balas "SETUJU ${ticket.id}".`,
    };
  }

  return { error: `Tool "${name}" tidak dikenal.` };
}
