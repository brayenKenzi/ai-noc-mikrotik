import dns from 'node:dns/promises';
import net from 'node:net';
import { sharedRouterOsPool } from './poller.js';
import type { RouterDevice } from './types.js';

export interface TracerouteHop {
  readonly hop: number;
  readonly address: string;
  readonly avgMs: number | null;
  readonly lossPct: number;
  readonly last: string;
  readonly status: string;
}

export interface RouterTracerouteResult {
  readonly router: string;
  readonly target: string;
  readonly maxHops: number;
  readonly hopsCount: number;
  readonly reached: boolean;
  readonly hops: readonly TracerouteHop[];
  readonly viaBackup?: boolean;
}

export interface WhoisIpLookupResult {
  readonly query: string;
  readonly resolvedIp: string;
  readonly asn: string;
  readonly asName: string;
  readonly isp: string;
  readonly org: string;
  readonly country: string;
  readonly region: string;
  readonly city: string;
  readonly reversePtr: string;
  readonly prefixRange?: string;
  readonly source: string;
}

export interface DnsLookupResult {
  readonly domain: string;
  readonly a: readonly string[];
  readonly aaaa: readonly string[];
  readonly cname: readonly string[];
  readonly ns: readonly string[];
  readonly mx: readonly { readonly exchange: string; readonly priority: number }[];
  readonly txt: readonly string[];
}

const VALID_HOSTNAME_OR_IP = /^[a-zA-Z0-9.-]{1,120}$/;

export function normalizeDiagnosticHost(raw: string): string {
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/^https?:\/\//i, '');
  cleaned = cleaned.split(/[/?#]/)[0]?.trim() ?? '';
  // Strip trailing :port if present (IPv4/domain)
  if (!cleaned.includes('[')) {
    const colonIdx = cleaned.indexOf(':');
    if (colonIdx > 0 && cleaned.lastIndexOf(':') === colonIdx) {
      cleaned = cleaned.slice(0, colonIdx);
    }
  }
  return cleaned.replace(/\.+$/, '');
}

/**
 * SSRF Guard: returns true for loopback, RFC1918 private networks, CGNAT, link-local,
 * unspecified, and reserved/multicast IP ranges.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  if (!ip) return true;

  const v4MappedMatch = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  const checkV4 = v4MappedMatch ? v4MappedMatch[1]! : ip;

  if (net.isIPv4(checkV4)) {
    const parts = checkV4.split('.').map((p) => Number.parseInt(p, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts as [number, number, number, number];
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8 RFC1918
    if (a === 127) return true; // 127.0.0.0/8 Loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 Link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // Multicast + reserved
    return false;
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('ff')) {
      return true;
    }
    return false;
  }

  return true;
}

/**
 * RouterOS /tool/traceroute emits progressive `.section` snapshots (`0`, `1`, ...).
 * Selects only the final highest numeric `.section` (or all rows when `.section` is absent)
 * and normalizes each hop cleanly for AI & human NOC inspection.
 */
export function parseMikrotikTracerouteRows(rows: readonly Record<string, string>[]): readonly TracerouteHop[] {
  if (!rows || rows.length === 0) return [];

  let maxSection = -1;
  let hasSections = false;
  for (const r of rows) {
    const rawSec = r['.section'];
    if (rawSec !== undefined && rawSec !== '') {
      const n = Number.parseInt(rawSec, 10);
      if (!Number.isNaN(n)) {
        hasSections = true;
        if (n > maxSection) maxSection = n;
      }
    }
  }

  const finalRows = hasSections
    ? rows.filter((r) => Number.parseInt(r['.section'] ?? '-1', 10) === maxSection)
    : rows;

  return finalRows.map((row, idx) => {
    const address = (row.address ?? '').trim() || '*';
    const rawLoss = Number.parseFloat(row.loss ?? '');
    const lossPct = Number.isFinite(rawLoss) ? rawLoss : address === '*' ? 100 : 0;
    const rawAvg = Number.parseFloat(row.avg ?? '');
    const avgMs = address === '*' || !Number.isFinite(rawAvg) ? null : Number(rawAvg.toFixed(1));
    const last = (row.last ?? '').trim();
    const status = (row.status || row.error || '').trim();
    return {
      hop: idx + 1,
      address,
      avgMs,
      lossPct,
      last,
      status,
    };
  });
}

export async function runRouterTraceroute(
  router: RouterDevice,
  resolvedSecret: string,
  rawTarget: string,
  maxHops = 15,
): Promise<RouterTracerouteResult> {
  const target = normalizeDiagnosticHost(rawTarget);
  if (!target || !VALID_HOSTNAME_OR_IP.test(target) || target.startsWith('-')) {
    throw new Error(`Target traceroute "${rawTarget}" tidak valid.`);
  }
  if (router.simulated) {
    throw new Error(`Router ${router.name} masih dalam mode SIMULASI.`);
  }
  const secret = (resolvedSecret || process.env[router.readSecretEnv] || '').trim();
  if (!secret) {
    throw new Error(`Kredensial API read-only untuk ${router.name} belum tersedia.`);
  }

  const clampedMaxHops = Math.min(Math.max(Math.round(maxHops || 15), 1), 20);
  const cmd = ['/tool/traceroute', `=address=${target}`, '=count=1', `=max-hops=${clampedMaxHops}`];

  const runOn = async (poolKey: string, host: string) =>
    sharedRouterOsPool.runTolerant(
      poolKey,
      {
        host,
        port: router.port,
        useTls: router.useTls,
        username: router.readUsername,
        secret,
        timeoutMs: 18_000,
      },
      [cmd],
    );

  let viaBackup = false;
  let outcomes;
  try {
    outcomes = await runOn(`${router.id}:diag`, router.host);
  } catch (err) {
    const backup = router.backupHost?.trim();
    if (!backup || backup === router.host) {
      throw err;
    }
    viaBackup = true;
    outcomes = await runOn(`${router.id}:diag-backup`, backup);
  }

  const first = outcomes[0];
  if (!first || !first.ok) {
    throw new Error(first?.error || `Gagal menjalankan /tool/traceroute di ${router.name}`);
  }

  const hops = parseMikrotikTracerouteRows(first.rows);
  const targetIsIp = net.isIP(target) !== 0;
  const lastHop = hops[hops.length - 1];
  const reached =
    hops.length > 0 &&
    Boolean(
      lastHop &&
        lastHop.address !== '*' &&
        lastHop.lossPct < 100 &&
        (targetIsIp ? lastHop.address === target : hops.length < clampedMaxHops),
    );

  return {
    router: router.name,
    target,
    maxHops: clampedMaxHops,
    hopsCount: hops.length,
    reached,
    hops,
    ...(viaBackup ? { viaBackup: true } : {}),
  };
}

export async function runWhoisIpLookup(rawTarget: string): Promise<WhoisIpLookupResult> {
  const cleaned = normalizeDiagnosticHost(rawTarget);
  if (!cleaned || !VALID_HOSTNAME_OR_IP.test(cleaned) || cleaned.startsWith('-')) {
    throw new Error(`Target IP/domain "${rawTarget}" tidak valid.`);
  }

  let resolvedIp = cleaned;
  if (net.isIP(cleaned) === 0) {
    const looked = await dns.lookup(cleaned, { family: 4 }).catch(() => null);
    if (!looked?.address) {
      throw new Error(`Domain "${cleaned}" gagal di-resolve ke IPv4.`);
    }
    resolvedIp = looked.address;
  }

  if (isPrivateOrReservedIp(resolvedIp)) {
    throw new Error(`IP ${resolvedIp} adalah alamat lokal/privat/reserved (tidak bisa di-lookup WHOIS publik).`);
  }

  // Primary: ip-api.com (rich ASN, ISP, Org, City, PTR in 1 fast call)
  try {
    const url = `http://ip-api.com/json/${encodeURIComponent(resolvedIp)}?fields=status,message,country,countryCode,regionName,city,isp,org,as,asname,reverse,query`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(6_000) });
    if (resp.ok) {
      const data = (await resp.json()) as Record<string, string | undefined>;
      if (data.status === 'success') {
        return {
          query: cleaned,
          resolvedIp: data.query || resolvedIp,
          asn: data.as || '-',
          asName: data.asname || '-',
          isp: data.isp || '-',
          org: data.org || '-',
          country: [data.country, data.countryCode ? `(${data.countryCode})` : ''].filter(Boolean).join(' ') || '-',
          region: data.regionName || '-',
          city: data.city || '-',
          reversePtr: data.reverse || '-',
          source: 'ip-api.com',
        };
      }
    }
  } catch {
    // Fallback cleanly to RDAP below
  }

  // Fallback: authoritative RDAP IP registry
  const rdapUrl = `https://rdap.org/ip/${encodeURIComponent(resolvedIp)}`;
  const rdapResp = await fetch(rdapUrl, {
    headers: { Accept: 'application/rdap+json, application/json' },
    signal: AbortSignal.timeout(6_000),
  });
  if (!rdapResp.ok) {
    throw new Error(`Lookup WHOIS/RDAP untuk ${resolvedIp} gagal (HTTP ${rdapResp.status}).`);
  }
  const rdap = (await rdapResp.json()) as {
    name?: string;
    country?: string;
    handle?: string;
    startAddress?: string;
    endAddress?: string;
  };
  return {
    query: cleaned,
    resolvedIp,
    asn: rdap.handle || '-',
    asName: rdap.name || '-',
    isp: rdap.name || '-',
    org: rdap.name || '-',
    country: rdap.country || '-',
    region: '-',
    city: '-',
    reversePtr: '-',
    prefixRange: rdap.startAddress && rdap.endAddress ? `${rdap.startAddress} - ${rdap.endAddress}` : undefined,
    source: 'rdap.org',
  };
}

export function parseMikrotikQueueRateMbps(rawRate: string | undefined): {
  readonly uploadMbps: number;
  readonly downloadMbps: number;
  readonly totalMbps: number;
} {
  if (!rawRate || typeof rawRate !== 'string') {
    return { uploadMbps: 0, downloadMbps: 0, totalMbps: 0 };
  }
  const parts = rawRate.trim().split('/');
  if (parts.length !== 2) {
    return { uploadMbps: 0, downloadMbps: 0, totalMbps: 0 };
  }
  const upBps = Number.parseFloat(parts[0] ?? '0');
  const downBps = Number.parseFloat(parts[1] ?? '0');
  const uploadMbps = Number.isFinite(upBps) && upBps > 0 ? Math.round((upBps / 1_000_000) * 100) / 100 : 0;
  const downloadMbps = Number.isFinite(downBps) && downBps > 0 ? Math.round((downBps / 1_000_000) * 100) / 100 : 0;
  const totalMbps = Math.round((uploadMbps + downloadMbps) * 100) / 100;
  return { uploadMbps, downloadMbps, totalMbps };
}

export async function runDnsLookup(rawDomain: string): Promise<DnsLookupResult> {
  const domain = normalizeDiagnosticHost(rawDomain);
  if (!domain || net.isIP(domain) !== 0 || !VALID_HOSTNAME_OR_IP.test(domain) || domain.startsWith('-')) {
    throw new Error(`Nama domain "${rawDomain}" tidak valid untuk DNS lookup.`);
  }

  const [aRes, aaaaRes, cnameRes, nsRes, mxRes, txtRes] = await Promise.allSettled([
    dns.resolve4(domain),
    dns.resolve6(domain),
    dns.resolveCname(domain),
    dns.resolveNs(domain),
    dns.resolveMx(domain),
    dns.resolveTxt(domain),
  ]);

  return {
    domain,
    a: aRes.status === 'fulfilled' ? aRes.value.slice(0, 10) : [],
    aaaa: aaaaRes.status === 'fulfilled' ? aaaaRes.value.slice(0, 10) : [],
    cname: cnameRes.status === 'fulfilled' ? cnameRes.value.slice(0, 10) : [],
    ns: nsRes.status === 'fulfilled' ? nsRes.value.slice(0, 10) : [],
    mx:
      mxRes.status === 'fulfilled'
        ? mxRes.value.slice(0, 10).map((m) => ({ exchange: m.exchange, priority: m.priority }))
        : [],
    txt: txtRes.status === 'fulfilled' ? txtRes.value.slice(0, 10).map((chunks) => chunks.join('')) : [],
  };
}
