import { sanitizePlainAiText } from './antigravityBridge.js';
import type { LiveRouterPingResult } from './poller.js';
import type { RouterDevice } from './types.js';

export interface LivePingIntent {
  readonly target: string;
  readonly targetLabel: string;
  readonly routers: readonly RouterDevice[];
  readonly isMultiRouter: boolean;
}

const DESTINATION_ALIASES: readonly {
  readonly pattern: RegExp;
  readonly target: string;
  readonly label: string;
}[] = [
  { pattern: /\b(?:fb|facebook|meta)\b/i, target: 'facebook.com', label: 'Facebook (facebook.com)' },
  { pattern: /\b(?:yt|youtube|yutub)\b/i, target: 'youtube.com', label: 'YouTube (youtube.com)' },
  { pattern: /\b(?:tt|tiktok|tik\s*tok)\b/i, target: 'tiktok.com', label: 'TikTok (tiktok.com)' },
  { pattern: /\b(?:ig|instagram)\b/i, target: 'instagram.com', label: 'Instagram (instagram.com)' },
  { pattern: /\b(?:wa|whatsapp)\b/i, target: 'whatsapp.com', label: 'WhatsApp (whatsapp.com)' },
  { pattern: /\b(?:google|goog|search)\b/i, target: 'google.com', label: 'Google (google.com)' },
  { pattern: /\b(?:cloudflare|cf)\b/i, target: '1.1.1.1', label: 'Cloudflare (1.1.1.1)' },
  { pattern: /\b(?:ml|mlbb|mobile\s*legends?)\b/i, target: 'm.mobilelegends.com', label: 'Mobile Legends' },
  { pattern: /\b(?:ff|free\s*fire)\b/i, target: 'ff.garena.com', label: 'Free Fire' },
  { pattern: /\b(?:shopee)\b/i, target: 'shopee.co.id', label: 'Shopee (shopee.co.id)' },
  { pattern: /\b(?:tokped|tokopedia)\b/i, target: 'tokopedia.com', label: 'Tokopedia (tokopedia.com)' },
  { pattern: /\b(?:short\s*drama|iptv)\b/i, target: '10.10.10.7', label: 'Server Short Drama / IPTV (10.10.10.7)' },
];

/**
 * Resolves either a common natural alias ("fb", "youtube", "ml") or an explicit
 * domain / IPv4 address mentioned in the prompt.
 */
export function resolveDestinationAlias(text: string): { readonly target: string; readonly label: string } | null {
  const ipv4Match = /\b((?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})\b/.exec(text);
  if (ipv4Match?.[1]) {
    return { target: ipv4Match[1], label: ipv4Match[1] };
  }

  const domainMatch = /\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|id|co\.id|my\.id|io|gg|tv|app|dev))\b/i.exec(
    text,
  );
  if (domainMatch?.[1]) {
    const clean = domainMatch[1].toLowerCase();
    return { target: clean, label: clean };
  }

  for (const entry of DESTINATION_ALIASES) {
    if (entry.pattern.test(text)) {
      return { target: entry.target, label: entry.label };
    }
  }
  return null;
}

function resolveTargetRouters(
  question: string,
  routers: readonly RouterDevice[],
  focusRouterId?: string,
): { readonly matched: readonly RouterDevice[]; readonly isMulti: boolean } {
  const q = question.toLowerCase();
  const live = routers.filter((r) => !r.simulated);
  const pool = live.length > 0 ? live : routers;

  if (/\b(?:semua|seluruh|all|tiap\s+site|semua\s+site|semua\s+router|semua\s+cabang)\b/i.test(q)) {
    const routingFleet = pool.filter((r) => r.role === 'core' || r.role === 'bras' || r.role === 'branch');
    const selected = routingFleet.length > 0 ? routingFleet : pool;
    return { matched: selected, isMulti: selected.length > 1 };
  }

  const wantsCrs = /\bcrs\b/i.test(q);
  const specificMatches: RouterDevice[] = [];

  for (const r of pool) {
    const rName = r.name.toLowerCase();
    const rAgent = r.agentName.toLowerCase();
    const rId = r.id.toLowerCase();
    if (q.includes(rId) || q.includes(rName) || q.includes(rAgent)) {
      specificMatches.push(r);
      continue;
    }

    const isCrs = r.deviceModel?.toLowerCase().includes('crs') || rName.startsWith('crs');
    if (wantsCrs !== isCrs && /lolan\b|bango\b|bangomolunow\b|kotobangon\b|\bktg\b|qairen\b|mongkonai\b/i.test(q)) {
      continue;
    }

    if (/lolan\b/i.test(q) && (rName.includes('lolan') || rId.includes('lolan'))) {
      specificMatches.push(r);
    } else if (/(?:bango|bangomolunow)\b/i.test(q) && (rName.includes('bango') || rId.includes('bango'))) {
      specificMatches.push(r);
    } else if (/(?:kotobangon|\bktg|qairen)\b/i.test(q) && (rName.includes('kotobangon') || rName.includes('qairen') || rId.includes('qairen'))) {
      specificMatches.push(r);
    } else if (/\b(?:ccr|momonet|pusat)\b/i.test(q) && r.role === 'bras') {
      specificMatches.push(r);
    } else if (/\bcore\b/i.test(q) && r.id === 'core-mongkonai') {
      specificMatches.push(r);
    } else if (/mongkonai\b/i.test(q) && wantsCrs && r.id === 'crs-backbone-01') {
      specificMatches.push(r);
    } else if (/mongkonai\b/i.test(q) && !wantsCrs && r.id === 'core-mongkonai') {
      specificMatches.push(r);
    }
  }

  if (specificMatches.length > 0) {
    const unique = Array.from(new Map(specificMatches.map((r) => [r.id, r])).values());
    return { matched: unique, isMulti: unique.length > 1 };
  }

  if (focusRouterId) {
    const focused = pool.find((r) => r.id === focusRouterId);
    if (focused) return { matched: [focused], isMulti: false };
  }

  const routingFleet = pool.filter((r) => r.role === 'core' || r.role === 'bras' || r.role === 'branch');
  const selected = routingFleet.length > 0 ? routingFleet : pool;
  return { matched: selected, isMulti: selected.length > 1 };
}

/**
 * Detects an explicit command from Boss/Admin asking SPV NOC to run a live `/ping` from
 * one or more routers to a specific destination (e.g. "cek koneksi ke fb di lolan").
 * Leaves fleet-wide queries without a destination (like "cek ping semua router") untouched.
 */
export function detectLivePingIntent(
  question: string,
  routers: readonly RouterDevice[],
  focusRouterId?: string,
): LivePingIntent | null {
  if (/semua\s+router\s+live|apakah\s+ada\s+yang\s+membengkak/i.test(question)) {
    return null;
  }
  const hasAction =
    /\b(?:ping|latensi|latency)\b/i.test(question) ||
    /\b(?:cek|periksa|tes|test|uji|check|coba|gimana|bagaimana)\s+(?:koneksi|akses|jalur|ke\b)/i.test(question) ||
    /\b(?:koneksi|akses|jalur)\s+.*\b(?:lancar|tembus|lemot|normal|down|putus)\b/i.test(question);
  if (!hasAction) return null;

  const dest = resolveDestinationAlias(question);
  if (!dest) return null;

  const { matched, isMulti } = resolveTargetRouters(question, routers, focusRouterId);
  if (matched.length === 0) return null;

  return {
    target: dest.target,
    targetLabel: dest.label,
    routers: matched,
    isMultiRouter: isMulti,
  };
}

function verdictText(status: LiveRouterPingResult['metric']['status']): string {
  if (status === 'ok') return 'LANCAR';
  if (status === 'high') return 'TINGGI';
  if (status === 'critical') return 'KRITIS';
  return 'RTO / PUTUS';
}

export function formatLivePingReply(
  intent: LivePingIntent,
  results: readonly LiveRouterPingResult[],
): string {
  const header = intent.isMultiRouter
    ? `HASIL TES PING LANGSUNG (${results.length} ROUTER -> ${intent.targetLabel})`
    : `HASIL TES PING LANGSUNG (${results[0]?.routerName ?? 'Router'} -> ${intent.targetLabel})`;

  const lines: string[] = [
    header,
    `━━━━━━━━━━━━━━━━━━━━━━━━`,
    ``,
  ];

  for (const r of results) {
    const m = r.metric;
    const backupTag = r.viaBackup ? ' [via VPN Backup]' : '';
    const ipNote = r.resolvedIp && r.resolvedIp !== r.target ? ` (IP ${r.resolvedIp})` : '';
    if (r.error && m.avgMs === null) {
      lines.push(`• ${r.routerName} (${r.agentName})${backupTag}: GAGAL — ${r.error}`);
    } else if (m.avgMs === null) {
      lines.push(`• ${r.routerName} (${r.agentName})${backupTag}: RTO (Loss 100%)${ipNote}`);
    } else {
      lines.push(
        `• ${r.routerName} (${r.agentName})${backupTag}: ${verdictText(m.status)} · Avg ${m.avgMs} ms (min ${m.minMs}/max ${m.maxMs} ms) · Loss ${m.packetLossPercent}%${ipNote}`,
      );
    }
  }

  const downList = results.filter((r) => r.metric.status === 'down' || r.metric.status === 'critical');
  const highList = results.filter((r) => r.metric.status === 'high');
  let conclusion: string;
  if (downList.length > 0) {
    conclusion = `Koneksi menuju ${intent.targetLabel} dari ${downList.map((d) => d.routerName).join(', ')} bermasalah (${downList[0]!.metric.status === 'down' ? 'RTO' : 'latensi kritis'}). Periksa DNS/routing menuju destinasi atau status uplink router terkait.`;
  } else if (highList.length > 0) {
    conclusion = `Koneksi ke ${intent.targetLabel} tetap tembus, namun latensi agak tinggi di ${highList.map((h) => `${h.routerName} (${h.metric.avgMs} ms)`).join(', ')}.`;
  } else {
    const fastest = [...results]
      .filter((r) => r.metric.avgMs !== null)
      .sort((a, b) => (a.metric.avgMs ?? 9999) - (b.metric.avgMs ?? 9999))[0];
    conclusion = fastest
      ? `Koneksi ke ${intent.targetLabel} dari ${results.length === 1 ? fastest.routerName : 'seluruh router yang diuji'} terpantau LANCAR (${fastest.metric.avgMs} ms, 0% loss).`
      : `Tes ping selesai.`;
  }

  lines.push(``, `KESIMPULAN SPV AI`, conclusion);
  return sanitizePlainAiText(lines.join('\n'));
}
