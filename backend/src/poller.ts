import { RouterOsClient, RouterOsSessionPool, type RouterOsCommandOutcome } from './routerosClient.js';
import { isRadiusTimeoutMessage, parseHotspotFailedLogin } from './syslogReceiver.js';
import { parseRouterOsPingRows, type PingThresholds } from './pingMonitor.js';
import { resolveRouterDutyProfile } from './linkWatchdog.js';
import { pollRouterSfpOptics } from './sfpMonitor.js';
import type {
  InterfaceMetric,
  PingMetric,
  RouterDevice,
  RouterHealthStatus,
  RouterTelemetry,
  SfpOpticalMetric,
  SyslogEntry,
} from './types.js';

interface CounterSample {
  readonly rxByte: number;
  readonly txByte: number;
  readonly timestampMs: number;
}

interface RouterPollCache {
  tick: number;
  temperatureC: number | null;
  voltageV: number | null;
  bgpPeersEstablished: number;
  bgpPeersTotal: number;
  sfpOptics: readonly SfpOpticalMetric[];
}

const interfaceCounterCache = new Map<string, CounterSample>();
const secondaryPollCache = new Map<string, RouterPollCache>();
export const sharedRouterOsPool = new RouterOsSessionPool();

export function computeHealthStatus(
  reachable: boolean,
  cpuLoadPercent: number,
  memoryUsedPercent: number,
  temperatureC: number | null,
): RouterHealthStatus {
  if (!reachable) return 'offline';
  if (cpuLoadPercent >= 90 || memoryUsedPercent >= 92 || (temperatureC !== null && temperatureC >= 75)) {
    return 'critical';
  }
  if (cpuLoadPercent >= 75 || memoryUsedPercent >= 82 || (temperatureC !== null && temperatureC >= 65)) {
    return 'warning';
  }
  return 'healthy';
}

export function parseSystemHealth(rows: readonly Record<string, string>[]): {
  readonly temperatureC: number | null;
  readonly voltageV: number | null;
} {
  let temperatureC: number | null = null;
  let voltageV: number | null = null;

  for (const row of rows) {
    const metricName = (row.name ?? '').toLowerCase();
    if (metricName && row.value !== undefined) {
      const parsedVal = Number.parseFloat(row.value);
      if (!Number.isNaN(parsedVal)) {
        if (metricName === 'temperature' || (metricName.includes('temperature') && temperatureC === null)) {
          temperatureC = parsedVal;
        } else if (metricName === 'voltage' && voltageV === null) {
          voltageV = parsedVal;
        }
      }
      continue;
    }

    const rawTemp = row.temperature ?? row['cpu-temperature'];
    if (rawTemp !== undefined && temperatureC === null) {
      const t = Number.parseFloat(rawTemp);
      if (!Number.isNaN(t)) temperatureC = t;
    }
    if (row.voltage !== undefined && voltageV === null) {
      const v = Number.parseFloat(row.voltage);
      if (!Number.isNaN(v)) voltageV = v;
    }
  }

  return { temperatureC, voltageV };
}

export function computeDeltaMbps(prevBytes: number, currentBytes: number, elapsedMs: number): number {
  if (elapsedMs <= 0 || currentBytes < prevBytes) {
    return 0;
  }
  const deltaBits = (currentBytes - prevBytes) * 8;
  const mbps = deltaBits / (elapsedMs * 1000);
  return Number(Math.max(0, mbps).toFixed(2));
}

export function parsePppActiveCount(outcome: RouterOsCommandOutcome | undefined): number {
  if (!outcome || !outcome.ok) return 0;
  if (outcome.doneAttrs.ret !== undefined) {
    const parsed = Number.parseInt(outcome.doneAttrs.ret, 10);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return outcome.rows.length;
}

export function parseBgpPeerStats(outcome: RouterOsCommandOutcome | undefined): {
  readonly established: number;
  readonly total: number;
} {
  if (!outcome || !outcome.ok) return { established: 0, total: 0 };
  const total = outcome.rows.length;
  const established = outcome.rows.filter(
    (row) => row.established === 'true' || (row.state ?? '').toLowerCase() === 'established',
  ).length;
  return { established, total };
}

export function isDynamicSubscriberInterface(row: Readonly<Record<string, string>>): boolean {
  if (row.dynamic === 'true') return true;
  const name = (row.name ?? '').toLowerCase();
  return (
    name.startsWith('<pppoe-') ||
    name.startsWith('<pptp-') ||
    name.startsWith('<l2tp-') ||
    name.startsWith('<ovpn-') ||
    name.startsWith('<sstp-')
  );
}

export function sortInterfaces(list: readonly InterfaceMetric[]): InterfaceMetric[] {
  return [...list].sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    if (a.disabled !== b.disabled) return a.disabled ? 1 : -1;
    const bwDiff = b.rxMbps + b.txMbps - (a.rxMbps + a.txMbps);
    if (Math.abs(bwDiff) > 0.05) return bwDiff;
    const aSfp = a.name.toLowerCase().includes('sfp') ? 0 : 1;
    const bSfp = b.name.toLowerCase().includes('sfp') ? 0 : 1;
    if (aSfp !== bSfp) return aSfp - bSfp;
    return a.name.localeCompare(b.name);
  });
}

export function parseRouterApiLogs(
  router: RouterDevice,
  rows: readonly Record<string, string>[],
): readonly SyslogEntry[] {
  const selfUser = router.readUsername.toLowerCase();
  const recentRows = rows
    .filter((row) => {
      const msg = (row.message ?? '').trim();
      if (!msg) return false;
      const lower = msg.toLowerCase();
      if (lower.includes(`user ${selfUser} logged`) && lower.includes('via api')) {
        return false;
      }
      // Ignore historical RouterOS logs from previous days (`nov/24 15:51:58`) or pre-NTP boot (`feb/01/1970 00:00:39`).
      // Live today logs in MikroTik `/log/print` use pure `HH:MM:SS` timestamps.
      const timeStr = (row.time ?? '').trim();
      if (timeStr && (/1970|20\d{2}/.test(timeStr) || /^[a-z]{3}\/\d{1,2}\b/i.test(timeStr))) {
        return false;
      }
      return true;
    })
    .slice(-60)
    .reverse();
  const nowIso = new Date().toISOString();

  return recentRows.map((row) => {
    const message = (row.message ?? '').trim();
    const rawTopics = (row.topics ?? 'system').toLowerCase().split(',').filter(Boolean);
    const topics = rawTopics.length > 0 ? rawTopics : ['system'];
    let severity: SyslogEntry['severity'] = 'info';
    if (isRadiusTimeoutMessage(message) || rawTopics.includes('critical')) {
      severity = 'critical';
    } else if (rawTopics.includes('error')) {
      severity = 'error';
    } else if (rawTopics.includes('warning') || parseHotspotFailedLogin({ topics, message }) !== null) {
      severity = 'warning';
    }

    const idKey = row['.id'] ?? '';
    const timeKey = row.time ?? '';
    return {
      id: `api:${router.id}:${idKey}:${timeKey}:${message.slice(0, 48)}`,
      routerId: router.id,
      sourceIp: router.host,
      timestamp: nowIso,
      topics,
      severity,
      message: timeKey ? `[${timeKey}] ${message}` : message,
    };
  });
}

export interface RouterPollResult {
  readonly telemetry: RouterTelemetry;
  readonly apiLogs: readonly SyslogEntry[];
}

export async function pollRouterTelemetry(
  router: RouterDevice,
  forceLive = false,
  resolvedSecret?: string,
): Promise<RouterTelemetry> {
  const res = await pollRouterWithLogs(router, forceLive, resolvedSecret, forceLive);
  return res.telemetry;
}

export async function pollRouterWithLogs(
  router: RouterDevice,
  forceLive = false,
  resolvedSecret?: string,
  oneShotTest = false,
): Promise<RouterPollResult> {
  if (router.simulated && !forceLive) {
    return { telemetry: generateSimulatedTelemetry(router), apiLogs: [] };
  }

  const secret =
    (resolvedSecret !== undefined && resolvedSecret !== '' ? resolvedSecret : process.env[router.readSecretEnv]) ?? '';
  if (!secret) {
    return {
      telemetry: {
        routerId: router.id,
        timestamp: new Date().toISOString(),
        reachable: false,
        uptime: '-',
        version: router.routerOsVersion,
        boardName: router.deviceModel ?? 'MikroTik',
        cpuLoadPercent: 0,
        memoryUsedPercent: 0,
        temperatureC: null,
        voltageV: null,
        activePppoeCount: 0,
        activeHotspotCount: 0,
        hotspotHostCount: 0,
        dhcpLeaseCount: 0,
        bgpPeersEstablished: 0,
        bgpPeersTotal: 0,
        interfaces: [],
        status: 'offline',
        lastError: `Password MikroTik belum diisi di GUI maupun ${router.readSecretEnv}`,
      },
      apiLogs: [],
    };
  }

  const primaryConnOpts = {
    host: router.host,
    port: router.port,
    useTls: router.useTls,
    username: router.readUsername,
    secret,
    timeoutMs: 5000,
  };

  const prevCache = secondaryPollCache.get(router.id);
  const tick = (prevCache?.tick ?? 0) + 1;
  // Pull heavier health/BGP/log queries on first poll, one-shot test, or every 3rd fast tick (~9s)
  const includeSecondary = oneShotTest || !prevCache || tick % 3 === 1;

  try {
    const bgpCommand =
      router.routerOsVersion === 'v7' ? ['/routing/bgp/session/print'] : ['/routing/bgp/peer/print'];
    const commands: string[][] = [
      ['/system/resource/print'],
      ['/interface/print'],
      ['/ppp/active/print', '=count-only='],
      ['/ip/hotspot/active/print', '=count-only='],
      ['/ip/hotspot/host/print', '=count-only='],
      ['/ip/dhcp-server/lease/print', '=count-only='],
    ];
    if (includeSecondary) {
      commands.push(['/system/health/print'], bgpCommand, ['/log/print']);
    }

    let activeConnOpts = primaryConnOpts;
    let activePoolKey = router.id;
    let connectedViaBackupVpn = false;
    let outcomes;
    try {
      outcomes = oneShotTest
        ? await new RouterOsClient(primaryConnOpts).connectAndRunTolerant(commands)
        : await sharedRouterOsPool.runTolerant(router.id, primaryConnOpts, commands);
    } catch (primaryErr) {
      const backupHost = router.backupHost?.trim() ?? '';
      if (backupHost && backupHost !== router.host) {
        activeConnOpts = {
          ...primaryConnOpts,
          host: backupHost,
          timeoutMs: 6000,
        };
        activePoolKey = `${router.id}:vpn`;
        connectedViaBackupVpn = true;
        outcomes = oneShotTest
          ? await new RouterOsClient(activeConnOpts).connectAndRunTolerant(commands)
          : await sharedRouterOsPool.runTolerant(activePoolKey, activeConnOpts, commands);
      } else {
        throw primaryErr;
      }
    }

    const [resOut, ifaceOut, pppOut, hsActiveOut, hsHostOut, dhcpOut, healthOut, bgpOut, logOut] = outcomes;

    const res = resOut?.ok ? (resOut.rows[0] ?? {}) : {};
    const cpuLoadPercent = Number(res['cpu-load'] ?? '0');
    const totalMem = Number(res['total-memory'] ?? '1');
    const freeMem = Number(res['free-memory'] ?? '0');
    const memoryUsedPercent = totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 100) : 0;

    const nowMs = Date.now();
    const rawInterfaces: InterfaceMetric[] = (ifaceOut?.ok ? ifaceOut.rows : [])
      .filter((row) => !isDynamicSubscriberInterface(row))
      .map((row) => {
        const name = row.name ?? 'ether';
        const rxByte = Number(row['rx-byte'] ?? '0');
        const txByte = Number(row['tx-byte'] ?? '0');
        const cacheKey = `${router.id}:${name}`;
        const prev = interfaceCounterCache.get(cacheKey);
        const rxMbps = prev ? computeDeltaMbps(prev.rxByte, rxByte, nowMs - prev.timestampMs) : 0;
        const txMbps = prev ? computeDeltaMbps(prev.txByte, txByte, nowMs - prev.timestampMs) : 0;
        interfaceCounterCache.set(cacheKey, { rxByte, txByte, timestampMs: nowMs });

        const defaultName = row['default-name'];
        return {
          name,
          ...(defaultName ? { defaultName } : {}),
          running: row.running === 'true',
          disabled: row.disabled === 'true',
          rxMbps,
          txMbps,
        };
      });
    const dutyProfile = resolveRouterDutyProfile(router);
    const watchedSet = new Set(dutyProfile.watchedInterfaces.map((n) => n.toLowerCase()));
    const sortedAll = sortInterfaces(rawInterfaces);
    const watchedFirst = sortedAll.filter((i) => watchedSet.has(i.name.toLowerCase()));
    const restIfaces = sortedAll.filter((i) => !watchedSet.has(i.name.toLowerCase()));
    const interfaces = [...watchedFirst, ...restIfaces].slice(0, Math.max(28, watchedFirst.length + 20));

    const activePppoeCount = parsePppActiveCount(pppOut);
    const activeHotspotCount = parsePppActiveCount(hsActiveOut);
    const hotspotHostCount = parsePppActiveCount(hsHostOut);
    const dhcpLeaseCount = parsePppActiveCount(dhcpOut);

    let temperatureC = prevCache?.temperatureC ?? null;
    let voltageV = prevCache?.voltageV ?? null;
    let bgpPeersEstablished = prevCache?.bgpPeersEstablished ?? 0;
    let bgpPeersTotal = prevCache?.bgpPeersTotal ?? 0;
    let sfpOptics: readonly SfpOpticalMetric[] = prevCache?.sfpOptics ?? [];

    if (includeSecondary) {
      const health = parseSystemHealth(healthOut?.ok ? healthOut.rows : []);
      temperatureC = health.temperatureC;
      voltageV = health.voltageV;
      const bgp = parseBgpPeerStats(bgpOut);
      bgpPeersEstablished = bgp.established;
      bgpPeersTotal = bgp.total;
    }

    // Poll SFP optical RX/TX dBm on first poll and every 10th tick (~30s) via persistent session
    const includeSfp = !oneShotTest && (!prevCache || tick % 10 === 1);
    if (includeSfp) {
      try {
        sfpOptics = await pollRouterSfpOptics(sharedRouterOsPool, router, activeConnOpts, rawInterfaces);
      } catch {
        // Keep previous cached SFP readings if monitor command fails transiently
      }
    }

    secondaryPollCache.set(router.id, {
      tick,
      temperatureC,
      voltageV,
      bgpPeersEstablished,
      bgpPeersTotal,
      sfpOptics,
    });

    const apiLogs = includeSecondary && logOut?.ok ? parseRouterApiLogs(router, logOut.rows) : [];

    return {
      telemetry: {
        routerId: router.id,
        timestamp: new Date(nowMs).toISOString(),
        reachable: true,
        uptime: res.uptime ?? '0s',
        version: res.version ?? router.routerOsVersion,
        boardName: res['board-name'] ?? router.deviceModel ?? 'MikroTik',
        cpuLoadPercent,
        memoryUsedPercent,
        temperatureC,
        voltageV,
        activePppoeCount,
        activeHotspotCount,
        hotspotHostCount,
        dhcpLeaseCount,
        bgpPeersEstablished,
        bgpPeersTotal,
        interfaces,
        sfpOptics,
        connectedHost: activeConnOpts.host,
        connectedViaBackupVpn,
        status: computeHealthStatus(true, cpuLoadPercent, memoryUsedPercent, temperatureC),
      },
      apiLogs,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Tidak dapat terhubung ke RouterOS API';
    return {
      telemetry: {
        routerId: router.id,
        timestamp: new Date().toISOString(),
        reachable: false,
        uptime: 'down',
        version: router.routerOsVersion,
        boardName: router.deviceModel ?? 'Unreachable',
        cpuLoadPercent: 0,
        memoryUsedPercent: 0,
        temperatureC: null,
        voltageV: null,
        activePppoeCount: 0,
        activeHotspotCount: 0,
        hotspotHostCount: 0,
        dhcpLeaseCount: 0,
        bgpPeersEstablished: 0,
        bgpPeersTotal: 0,
        interfaces: [],
        status: 'offline',
        lastError: message,
      },
      apiLogs: [],
    };
  }
}

export function buildInterfacePingCommand(
  interfaceName: string,
  target: string,
): { readonly words: readonly string[]; readonly label: string } {
  const cleanIf = interfaceName.trim();
  const cleanTarget = target.trim();
  if (/^(auto|default|wan)$/i.test(cleanIf)) {
    return {
      words: ['/ping', `=address=${cleanTarget}`, '=count=4'],
      label: `Internet → ${cleanTarget}`,
    };
  }
  return {
    words: ['/ping', `=address=${cleanTarget}`, `=interface=${cleanIf}`, '=count=4'],
    label: `${cleanIf} → ${cleanTarget}`,
  };
}

export interface LiveRouterPingResult {
  readonly routerId: string;
  readonly routerName: string;
  readonly agentName: string;
  readonly target: string;
  readonly resolvedIp: string | null;
  readonly metric: PingMetric;
  readonly viaBackup: boolean;
  readonly error?: string;
}

async function executeRouterOsPingWithBackup(
  router: RouterDevice,
  secret: string,
  words: readonly string[],
): Promise<{ readonly rows: Record<string, string>[] | null; readonly viaBackup: boolean; readonly error?: string }> {
  const runViaHost = async (poolKey: string, host: string) =>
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
      [words],
    );

  let outcome;
  let lastErr: string | undefined;
  try {
    [outcome] = await runViaHost(router.id, router.host);
    if (outcome && !outcome.ok) lastErr = outcome.error;
  } catch (e) {
    outcome = undefined;
    lastErr = e instanceof Error ? e.message : 'Ping gagal';
  }

  let viaBackup = false;
  const backupHost = router.backupHost?.trim();
  if ((!outcome || !outcome.ok) && backupHost && backupHost !== router.host) {
    try {
      [outcome] = await runViaHost(`${router.id}:backup`, backupHost);
      if (outcome?.ok) {
        viaBackup = true;
        lastErr = undefined;
      } else if (outcome?.error) {
        lastErr = outcome.error;
      }
    } catch (e) {
      outcome = undefined;
      lastErr = e instanceof Error ? e.message : lastErr;
    }
  }

  return {
    rows: outcome?.ok ? outcome.rows : null,
    viaBackup,
    ...(lastErr ? { error: lastErr } : {}),
  };
}

export function resolveInterfacePingTargets(rawTarget: string): readonly string[] {
  const parts = rawTarget
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && /^[a-zA-Z0-9._:-]+$/.test(t) && !t.startsWith('-'));
  const unique = Array.from(new Set(parts)).slice(0, 3);
  if (unique.length === 1) {
    const only = unique[0]!;
    if (only === '1.1.1.1' || only === '1.0.0.1') {
      return [only, '8.8.8.8'];
    }
    if (only === '8.8.8.8' || only === '8.8.4.4') {
      return [only, '1.1.1.1'];
    }
  }
  return unique;
}

/**
 * Executes an ICMP ping FROM INSIDE the MikroTik router out through a specific interface
 * (or the active default WAN route when `interfaceName` is `"auto"` / `"default"` / `"wan"`)
 * with automatic comparator fallback (`1.1.1.1` <-> `8.8.8.8` or comma-separated list)
 * so single-provider routing quirks never trigger false RTO alarms.
 */
export async function pollRouterInterfacePing(
  router: RouterDevice,
  resolvedSecret: string | undefined,
  thresholds: PingThresholds,
): Promise<PingMetric | null> {
  if (router.simulated) return null;
  const profile = resolveRouterDutyProfile(router);
  const cfg = profile.interfacePing;
  if (!cfg || !cfg.interfaceName.trim() || !cfg.target.trim()) return null;

  if (!/^[a-zA-Z0-9._:/\s-]+$/.test(cfg.interfaceName)) {
    return null;
  }

  const targets = resolveInterfacePingTargets(cfg.target);
  if (targets.length === 0) return null;

  const secret =
    (resolvedSecret !== undefined && resolvedSecret !== '' ? resolvedSecret : process.env[router.readSecretEnv]) ?? '';
  if (!secret) return null;

  const effectiveThresholds: PingThresholds = {
    warnMs: cfg.warnMs ?? thresholds.warnMs,
    critMs: cfg.critMs ?? thresholds.critMs,
    lossCritPct: thresholds.lossCritPct,
  };

  const pingOneTarget = async (target: string): Promise<PingMetric> => {
    const { words, label } = buildInterfacePingCommand(cfg.interfaceName, target);
    const execRes = await executeRouterOsPingWithBackup(router, secret, words);
    if (!execRes.rows) {
      return {
        target,
        label,
        minMs: null,
        avgMs: null,
        maxMs: null,
        packetLossPercent: 100,
        status: 'down',
        updatedAt: new Date().toISOString(),
      };
    }
    return parseRouterOsPingRows(execRes.rows, target, label, effectiveThresholds);
  };

  const primaryMetric = await pingOneTarget(targets[0]!);
  if (primaryMetric.status === 'ok' || primaryMetric.status === 'high' || targets.length === 1) {
    return primaryMetric;
  }

  // Primary target failed or went critical: verify with comparator target(s) before declaring outage!
  for (const altTarget of targets.slice(1)) {
    const altMetric = await pingOneTarget(altTarget);
    if (altMetric.status === 'ok' || altMetric.status === 'high') {
      return altMetric;
    }
  }

  const prefix = /^(auto|default|wan)$/i.test(cfg.interfaceName.trim()) ? 'Internet' : cfg.interfaceName.trim();
  return {
    ...primaryMetric,
    target: targets.join(' & '),
    label: `${prefix} → ${targets.join(' & ')}`,
  };
}

/**
 * Runs an on-demand live `/ping` from inside any router to an arbitrary hostname or IPv4 target.
 */
export async function runLiveRouterPing(
  router: RouterDevice,
  target: string,
  resolvedSecret: string | undefined,
  thresholds: PingThresholds,
  count = 4,
): Promise<LiveRouterPingResult> {
  const cleanTarget = target.trim();
  const safeCount = Math.min(5, Math.max(2, Math.round(count)));
  const label = `${router.name} → ${cleanTarget}`;

  const downResult = (error: string): LiveRouterPingResult => ({
    routerId: router.id,
    routerName: router.name,
    agentName: router.agentName,
    target: cleanTarget,
    resolvedIp: null,
    viaBackup: false,
    error,
    metric: {
      target: cleanTarget,
      label,
      minMs: null,
      avgMs: null,
      maxMs: null,
      packetLossPercent: 100,
      status: 'down',
      updatedAt: new Date().toISOString(),
    },
  });

  if (!/^[a-zA-Z0-9.-]{1,120}$/.test(cleanTarget) || cleanTarget.startsWith('-')) {
    return downResult('Target hostname/IP tidak valid');
  }
  if (router.simulated) {
    return downResult('Router masih mode SIMULASI');
  }

  const secret =
    (resolvedSecret !== undefined && resolvedSecret !== '' ? resolvedSecret : process.env[router.readSecretEnv]) ?? '';
  if (!secret) {
    return downResult('Kredensial read-only router belum tersedia');
  }

  const execRes = await executeRouterOsPingWithBackup(router, secret, [
    '/ping',
    `=address=${cleanTarget}`,
    `=count=${safeCount}`,
  ]);
  if (!execRes.rows) {
    return downResult(execRes.error ?? 'Gagal menjalankan /ping di router');
  }

  const resolvedIp = execRes.rows.find((row) => Boolean(row.host?.trim()))?.host?.trim() ?? null;
  const metric = parseRouterOsPingRows(execRes.rows, cleanTarget, label, thresholds);
  return {
    routerId: router.id,
    routerName: router.name,
    agentName: router.agentName,
    target: cleanTarget,
    resolvedIp,
    metric,
    viaBackup: execRes.viaBackup,
  };
}

function generateSimulatedTelemetry(router: RouterDevice): RouterTelemetry {
  const wave = Math.sin(Date.now() / 20000 + router.deskX + router.deskZ);
  const baseCpu = router.role === 'bras' ? 38 : router.role === 'core' ? 22 : 26;
  const cpuLoadPercent = Math.max(5, Math.min(95, Math.round(baseCpu + wave * 10)));
  const memoryUsedPercent = router.role === 'bras' ? 52 : router.role === 'core' ? 31 : 44;
  const temperatureC = router.role === 'bras' ? 48 : router.role === 'core' ? 43 : 39;

  const isCrs = router.name.toLowerCase().includes('crs');
  const isCcr = router.name.toLowerCase().includes('ccr');

  return {
    routerId: router.id,
    timestamp: new Date().toISOString(),
    reachable: true,
    uptime: '18d 06:42:10',
    version: router.routerOsVersion === 'v7' ? '7.18.2 (stable)' : '6.49.17 (long-term)',
    boardName: isCcr ? 'CCR2004-16G-2S+' : isCrs ? 'CRS326-24S+2Q+RM' : 'RB750Gr3',
    cpuLoadPercent,
    memoryUsedPercent,
    temperatureC,
    voltageV: isCrs ? 24.4 : isCcr ? 24.1 : 23.8,
    activePppoeCount: router.role === 'bras' ? 350 : router.role === 'branch' ? 52 : 0,
    activeHotspotCount: router.role === 'bras' ? 42 : router.role === 'branch' ? 14 : 0,
    hotspotHostCount: router.role === 'bras' ? 58 : router.role === 'branch' ? 19 : 0,
    dhcpLeaseCount: router.role === 'bras' ? 120 : router.role === 'branch' ? 35 : 0,
    bgpPeersEstablished: router.role === 'core' ? 2 : router.role === 'bras' ? 3 : 0,
    bgpPeersTotal: router.role === 'core' ? 2 : router.role === 'bras' ? 3 : 0,
    interfaces: isCrs
      ? [
          { name: 'sfp-sfpplus1-Uplink', running: true, disabled: false, rxMbps: 842.4, txMbps: 295.1 },
          { name: 'sfp-sfpplus2-Ring', running: true, disabled: false, rxMbps: 410.8, txMbps: 405.3 },
          { name: 'ether1-Mgmt', running: true, disabled: false, rxMbps: 4.2, txMbps: 2.1 },
        ]
      : isCcr
        ? [
            { name: 'ether1-UPLINK', running: true, disabled: false, rxMbps: 450.4, txMbps: 34.2 },
            { name: 'bridge-OLT', running: true, disabled: false, rxMbps: 26.5, txMbps: 342.6 },
            { name: 'ether1-Mgmt', running: true, disabled: false, rxMbps: 8.4, txMbps: 3.9 },
          ]
        : [
            { name: 'ether1-WAN-Backbone', running: true, disabled: false, rxMbps: 145.6, txMbps: 32.8 },
            { name: 'ether2-Client-PPPoE', running: true, disabled: false, rxMbps: 31.4, txMbps: 142.1 },
            { name: 'ether5-Hotspot', running: true, disabled: false, rxMbps: 12.1, txMbps: 28.4 },
          ],
    status: computeHealthStatus(true, cpuLoadPercent, memoryUsedPercent, temperatureC),
  };
}
