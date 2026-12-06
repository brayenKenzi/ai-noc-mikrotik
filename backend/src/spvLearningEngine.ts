import fs from 'node:fs/promises';
import path from 'node:path';
import type { InterfaceMetric, RouterDevice, RouterTelemetry, SyslogEntry } from './types.js';
import { isRadiusTimeoutMessage, parseHotspotFailedLogin } from './syslogReceiver.js';

export interface HourlyResourceBucket {
  readonly avgCpuPct: number;
  readonly avgRamPct: number;
  readonly samples: number;
}

export interface RouterResourceProfile {
  readonly routerId: string;
  readonly routerName: string;
  readonly agentName: string;
  readonly peakCpuPct: number;
  readonly peakCpuHour: number;
  readonly avgRamPct: number;
  readonly avgPingMs: number | null;
  readonly pingSamples: number;
  readonly hourly: Readonly<Record<string, HourlyResourceBucket>>;
}

export interface SfpBaselineEntry {
  readonly routerId: string;
  readonly routerName: string;
  readonly port: string;
  readonly baselineRxDbm: number;
  readonly lastRxDbm: number;
  readonly samples: number;
  readonly updatedAt: string;
}

export interface ProactiveFinding {
  readonly key: string;
  readonly category: 'resource' | 'sfp' | 'ping' | 'link' | 'auth';
  readonly severity: 'warning' | 'critical';
  readonly routerId: string;
  readonly routerName: string;
  readonly agentName: string;
  readonly title: string;
  readonly detail: string;
  readonly recommendation: string;
  readonly firstObservedAt: string;
  readonly streak: number;
}

export interface CmkHourlyBucket {
  readonly avgRxMbps: number;
  readonly avgTxMbps: number;
  readonly avgTotalMbps: number;
  readonly maxMbps: number;
  readonly samples: number;
}

export interface CmkTrafficProfile {
  readonly routerId: string;
  readonly routerName: string;
  readonly agentName: string;
  readonly interfaceName: string;
  readonly saturationCapMbps: number;
  readonly peakRxMbps: number;
  readonly peakTotalMbps: number;
  readonly peakHour: number;
  readonly lastRxMbps: number;
  readonly lastTxMbps: number;
  readonly lastTotalMbps: number;
  readonly hourly: Readonly<Record<string, CmkHourlyBucket>>;
}

export interface CmkWatchdogEvent {
  readonly kind: 'saturated' | 'total_drop' | 'recovered';
  readonly key: string;
  readonly routerId: string;
  readonly routerName: string;
  readonly agentName: string;
  readonly interfaceName: string;
  readonly headline: string;
  readonly verificationNote: string;
}

export interface SpvLearnedKnowledgeContext {
  readonly learnedRoutersCount: number;
  readonly routerBaselines: readonly {
    readonly routerName: string;
    readonly agentName: string;
    readonly avgCpuThisHourPct: number | null;
    readonly avgCpuSamples: number;
    readonly peakCpuPct: number;
    readonly peakCpuHour: number;
    readonly avgRamPct: number;
    readonly avgPingMs: number | null;
    readonly pingSamples: number;
    readonly sfpCount: number;
  }[];
  readonly sfpDriftWatch: readonly {
    readonly routerName: string;
    readonly port: string;
    readonly baselineRxDbm: number;
    readonly currentRxDbm: number;
    readonly driftDb: number;
  }[];
  readonly cmkTrafficProfile: {
    readonly routerName: string;
    readonly interfaceName: string;
    readonly saturationCapMbps: number;
    readonly currentRxMbps: number;
    readonly currentTxMbps: number;
    readonly avgTotalThisHourMbps: number | null;
    readonly peakRxMbps: number;
    readonly peakTotalMbps: number;
    readonly peakHour: number;
    readonly activeAlerts: readonly string[];
  } | null;
  readonly activeProactiveFindings: readonly ProactiveFinding[];
  readonly waBudget: {
    readonly sentToday: number;
    readonly maxPerDay: number;
    readonly quietHours: boolean;
    readonly minGapHours: number;
  };
}

export interface SpvLearningEngineOptions {
  readonly maxDailyWaDigests?: number;
  readonly perFindingCooldownMs?: number;
  readonly globalDigestGapMs?: number;
  readonly observeIntervalMs?: number;
  readonly cmkSaturationCapMbps?: number;
}

interface PersistedKnowledgeState {
  readonly updatedAt: string;
  readonly profiles: Readonly<Record<string, RouterResourceProfile>>;
  readonly sfpBaselines: Readonly<Record<string, SfpBaselineEntry>>;
  readonly cmkProfile: CmkTrafficProfile | null;
  readonly lastDispatchedByKey: Readonly<Record<string, number>>;
  readonly lastGlobalDigestMs: number;
  readonly dailyDigestDate: string;
  readonly dailyDigestCount: number;
}

const DEFAULT_OBSERVE_INTERVAL_MS = 115_000;
const DEFAULT_FLUSH_INTERVAL_MS = 180_000;
const DEFAULT_PER_FINDING_COOLDOWN_MS = 6 * 3_600_000;
const DEFAULT_GLOBAL_DIGEST_GAP_MS = 2 * 3_600_000;
const DEFAULT_MAX_DAILY_WA_DIGESTS = 3;
const REQUIRED_CONFIRM_STREAK = 3;
const CMK_SATURATION_CONFIRM_STREAK = 5;
const CMK_DEFAULT_CAP_MBPS = 500;
const LINK_FLAP_WINDOW_MS = 6 * 3_600_000;
const AUTH_LOOP_WINDOW_MS = 3_600_000;

/**
 * Resolves the primary CMK ISP uplink interface strictly on the core router (`CORE Mongkonai`),
 * preferring `vlan2000-CMK` or `ether1-METRO CMK`, and ignoring branch VPN standby tunnels named `CMK`.
 */
export function findPrimaryCmkInterface(
  router: RouterDevice,
  interfaces: readonly InterfaceMetric[],
): InterfaceMetric | null {
  if (router.role !== 'core' && router.dutyRole !== 'core_vlan_watchdog') {
    return null;
  }
  const exactVlan = interfaces.find((i) => i.name.trim().toLowerCase() === 'vlan2000-cmk');
  if (exactVlan) return exactVlan;
  const coreCmk = interfaces.find((i) => /(?:vlan.*cmk|metro.*cmk)/i.test(i.name));
  return coreCmk ?? null;
}

/**
 * Sleep / maintenance window (23:00–06:59 local): suppress proactive WA digests so
 * non-emergency trend advisories wait until daytime without waking the owner.
 */
export function isProactiveQuietHour(date = new Date()): boolean {
  const h = date.getHours();
  return h >= 23 || h < 7;
}

function localDateKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function extractFlapInterfaceName(message: string): string | null {
  const match = /\b([a-z0-9_.-]+(?:sfp|ether|vlan|bridge|combo)[a-z0-9_.-]*)\s+link down\b/i.exec(message);
  if (match?.[1]) return match[1];
  const fallback = /\b([a-z0-9_.-]+)\s+link down\b/i.exec(message);
  return fallback?.[1] ?? null;
}

/**
 * Autonomous multi-metric learner & proactive advisor (`data/spv-knowledge.json`).
 * Learns per-router CPU, RAM, latency, and SFP RX dBm baselines across hours,
 * detects sustained anomalies (never transient spikes), and dispatches bundled
 * proactive insights under strict 4-layer anti-spam WA controls.
 */
export class SpvLearningEngine {
  private readonly filePath: string;
  private readonly observeIntervalMs: number;
  private readonly perFindingCooldownMs: number;
  private readonly globalDigestGapMs: number;
  private readonly maxDailyWaDigests: number;
  private readonly cmkSaturationCapMbps: number;

  private profiles: Readonly<Record<string, RouterResourceProfile>> = {};
  private sfpBaselines: Readonly<Record<string, SfpBaselineEntry>> = {};
  private cmkProfile: CmkTrafficProfile | null = null;
  private streaks: Readonly<Record<string, { readonly count: number; readonly firstObservedAt: string }>> = {};
  private cmkSatStreak = 0;
  private cmkSatOkStreak = 0;
  private cmkSatActive = false;
  private cmkDropStreak = 0;
  private cmkDropOkStreak = 0;
  private cmkDropActive = false;
  private cmkLastLiveMbps = 0;
  private cmkLastHourlySampleMs = 0;
  private currentFindings: readonly ProactiveFinding[] = [];
  private lastDispatchedByKey: Readonly<Record<string, number>> = {};
  private lastGlobalDigestMs = 0;
  private dailyDigestDate = localDateKey();
  private dailyDigestCount = 0;
  private lastObserveMs = 0;
  private lastFlushMs = 0;
  private dirty = false;

  constructor(dataDir: string, options: SpvLearningEngineOptions = {}) {
    this.filePath = path.join(dataDir, 'spv-knowledge.json');
    this.observeIntervalMs = options.observeIntervalMs ?? DEFAULT_OBSERVE_INTERVAL_MS;
    this.perFindingCooldownMs = options.perFindingCooldownMs ?? DEFAULT_PER_FINDING_COOLDOWN_MS;
    this.globalDigestGapMs = options.globalDigestGapMs ?? DEFAULT_GLOBAL_DIGEST_GAP_MS;
    this.maxDailyWaDigests = options.maxDailyWaDigests ?? DEFAULT_MAX_DAILY_WA_DIGESTS;
    this.cmkSaturationCapMbps = options.cmkSaturationCapMbps ?? CMK_DEFAULT_CAP_MBPS;
  }

  async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedKnowledgeState>;
      if (parsed.profiles && typeof parsed.profiles === 'object') {
        this.profiles = { ...parsed.profiles };
      }
      if (parsed.sfpBaselines && typeof parsed.sfpBaselines === 'object') {
        this.sfpBaselines = { ...parsed.sfpBaselines };
      }
      if (parsed.cmkProfile && typeof parsed.cmkProfile === 'object') {
        this.cmkProfile = parsed.cmkProfile;
        this.cmkLastLiveMbps = Math.max(parsed.cmkProfile.lastTotalMbps ?? 0, parsed.cmkProfile.peakTotalMbps ?? 0);
      }
      if (parsed.lastDispatchedByKey && typeof parsed.lastDispatchedByKey === 'object') {
        this.lastDispatchedByKey = { ...parsed.lastDispatchedByKey };
      }
      if (typeof parsed.lastGlobalDigestMs === 'number' && Number.isFinite(parsed.lastGlobalDigestMs)) {
        this.lastGlobalDigestMs = parsed.lastGlobalDigestMs;
      }
      if (typeof parsed.dailyDigestDate === 'string' && parsed.dailyDigestDate) {
        this.dailyDigestDate = parsed.dailyDigestDate;
      }
      if (typeof parsed.dailyDigestCount === 'number' && Number.isFinite(parsed.dailyDigestCount)) {
        this.dailyDigestCount = parsed.dailyDigestCount;
      }
    } catch {
      await this.flush();
    }
  }

  async observeFleet(
    routers: readonly RouterDevice[],
    telemetryMap: ReadonlyMap<string, RouterTelemetry>,
    logsByRouter: ReadonlyMap<string, readonly SyslogEntry[]>,
    now = new Date(),
    bypassInterval = false,
  ): Promise<void> {
    const nowMs = now.getTime();
    if (!bypassInterval && nowMs - this.lastObserveMs < this.observeIntervalMs) {
      return;
    }
    this.lastObserveMs = nowMs;

    const hourKey = String(now.getHours());
    const nowIso = now.toISOString();
    let nextProfiles = { ...this.profiles };
    let nextSfps = { ...this.sfpBaselines };
    const nextStreaks: Record<string, { readonly count: number; readonly firstObservedAt: string }> = {};
    const findings: ProactiveFinding[] = [];

    const bumpStreak = (key: string, condition: boolean): number => {
      if (!condition) return 0;
      const prev = this.streaks[key];
      const count = (prev?.count ?? 0) + 1;
      nextStreaks[key] = {
        count,
        firstObservedAt: prev?.firstObservedAt ?? nowIso,
      };
      return count;
    };

    for (const router of routers) {
      if (router.simulated) continue;
      const tel = telemetryMap.get(router.id);
      if (!tel || !tel.reachable) continue;

      const prevProf = nextProfiles[router.id];
      const prevBucket = prevProf?.hourly[hourKey];
      const nextBucket: HourlyResourceBucket = prevBucket
        ? {
            avgCpuPct: round1(prevBucket.avgCpuPct * 0.88 + tel.cpuLoadPercent * 0.12),
            avgRamPct: round1(prevBucket.avgRamPct * 0.88 + tel.memoryUsedPercent * 0.12),
            samples: Math.min(9999, prevBucket.samples + 1),
          }
        : {
            avgCpuPct: round1(tel.cpuLoadPercent),
            avgRamPct: round1(tel.memoryUsedPercent),
            samples: 1,
          };

      let nextAvgPing = prevProf?.avgPingMs ?? null;
      let nextPingSamples = prevProf?.pingSamples ?? 0;
      if (tel.ping && tel.ping.avgMs !== null && tel.ping.status !== 'down') {
        nextAvgPing =
          nextAvgPing !== null && nextPingSamples > 0
            ? round1(nextAvgPing * 0.9 + tel.ping.avgMs * 0.1)
            : round1(tel.ping.avgMs);
        nextPingSamples = Math.min(9999, nextPingSamples + 1);
      }

      const isNewPeakCpu = !prevProf || tel.cpuLoadPercent > prevProf.peakCpuPct;
      const nextProf: RouterResourceProfile = {
        routerId: router.id,
        routerName: router.name,
        agentName: router.agentName,
        peakCpuPct: isNewPeakCpu ? round1(tel.cpuLoadPercent) : prevProf.peakCpuPct,
        peakCpuHour: isNewPeakCpu ? now.getHours() : prevProf.peakCpuHour,
        avgRamPct: prevProf
          ? round1(prevProf.avgRamPct * 0.88 + tel.memoryUsedPercent * 0.12)
          : round1(tel.memoryUsedPercent),
        avgPingMs: nextAvgPing,
        pingSamples: nextPingSamples,
        hourly: {
          ...(prevProf?.hourly ?? {}),
          [hourKey]: nextBucket,
        },
      };
      nextProfiles = { ...nextProfiles, [router.id]: nextProf };

      // 1. Sustained CPU saturation check (exclude early unstable first samples before baseline exists)
      const baselineCpu = prevBucket?.avgCpuPct ?? tel.cpuLoadPercent;
      const baselineSamples = prevBucket?.samples ?? 0;
      const isCpuHigh =
        tel.cpuLoadPercent >= 78 ||
        (tel.cpuLoadPercent >= 68 && baselineSamples >= 5 && tel.cpuLoadPercent >= baselineCpu + 25);
      const cpuKey = `cpu_saturation:${router.id}`;
      const cpuStreak = bumpStreak(cpuKey, isCpuHigh);
      if (cpuStreak >= REQUIRED_CONFIRM_STREAK) {
        findings.push({
          key: cpuKey,
          category: 'resource',
          severity: tel.cpuLoadPercent >= 88 ? 'critical' : 'warning',
          routerId: router.id,
          routerName: router.name,
          agentName: router.agentName,
          title: `CPU ${router.name} tinggi konsisten (${tel.cpuLoadPercent}%)`,
          detail: `CPU bertahan di ${tel.cpuLoadPercent}% selama ${cpuStreak} observasi beruntun${baselineSamples >= 5 ? ` (rata-rata jam ini ${baselineCpu}%)` : ''}.`,
          recommendation: `Audit rule Firewall RAW/Mangle ber-content, queue aktif, atau pertimbangkan pembagian beban perangkat.`,
          firstObservedAt: nextStreaks[cpuKey]!.firstObservedAt,
          streak: cpuStreak,
        });
      }

      // 2. Ping latency creep check (relative to router's own learned baseline)
      const pingKey = `ping_creep:${router.id}`;
      const isPingCreep = Boolean(
        tel.ping &&
          tel.ping.avgMs !== null &&
          tel.ping.status !== 'down' &&
          prevProf &&
          prevProf.pingSamples >= 5 &&
          prevProf.avgPingMs !== null &&
          tel.ping.avgMs >= Math.max(45, prevProf.avgPingMs * 2.5),
      );
      const pingStreak = bumpStreak(pingKey, isPingCreep);
      if (pingStreak >= REQUIRED_CONFIRM_STREAK && tel.ping?.avgMs !== null && prevProf?.avgPingMs !== null) {
        findings.push({
          key: pingKey,
          category: 'ping',
          severity: tel.ping!.avgMs! >= 100 ? 'critical' : 'warning',
          routerId: router.id,
          routerName: router.name,
          agentName: router.agentName,
          title: `Latensi ${router.name} merangkak naik (${tel.ping!.avgMs} ms)`,
          detail: `Ping stabil naik ke ${tel.ping!.avgMs} ms vs baseline normal ${prevProf!.avgPingMs} ms (${pingStreak}x berturut-turut).`,
          recommendation: `Periksa saturasi uplink, antrean HTB/SFQ, atau jalur radio/FO menuju ${router.host}.`,
          firstObservedAt: nextStreaks[pingKey]!.firstObservedAt,
          streak: pingStreak,
        });
      }

      // 3. SFP optical RX dBm baseline learning & gradual drift watch (before critical threshold)
      for (const sfp of tel.sfpOptics ?? []) {
        if (sfp.health === 'empty' || sfp.rxPowerDbm === null) continue;
        const sfpKey = `${router.id}:${sfp.name}`;
        const prevSfp = nextSfps[sfpKey];
        const isHealthyReading = sfp.health === 'ok' && sfp.rxPowerDbm > -22;
        const nextBaseline = prevSfp
          ? isHealthyReading
            ? round1(Math.max(prevSfp.baselineRxDbm, prevSfp.baselineRxDbm * 0.92 + sfp.rxPowerDbm * 0.08))
            : prevSfp.baselineRxDbm
          : round1(sfp.rxPowerDbm);

        nextSfps = {
          ...nextSfps,
          [sfpKey]: {
            routerId: router.id,
            routerName: router.name,
            port: sfp.name,
            baselineRxDbm: nextBaseline,
            lastRxDbm: round1(sfp.rxPowerDbm),
            samples: Math.min(9999, (prevSfp?.samples ?? 0) + 1),
            updatedAt: nowIso,
          },
        };

        const driftDb = round1(nextBaseline - sfp.rxPowerDbm);
        const driftFindingKey = `sfp_drift:${router.id}:${sfp.name}`;
        const hasDrifted =
          Boolean(prevSfp) && driftDb >= 2.5 && sfp.rxPowerDbm <= -20.5 && sfp.health !== 'critical';
        const driftStreak = bumpStreak(driftFindingKey, hasDrifted);
        if (driftStreak >= REQUIRED_CONFIRM_STREAK) {
          findings.push({
            key: driftFindingKey,
            category: 'sfp',
            severity: 'warning',
            routerId: router.id,
            routerName: router.name,
            agentName: router.agentName,
            title: `Redaman optik ${router.name} ${sfp.name} turun ${driftDb} dB`,
            detail: `RX turun ke ${sfp.rxPowerDbm} dBm dari baseline sehat ${nextBaseline} dBm selama ${driftStreak} pemeriksaan.`,
            recommendation: `Jadwalkan pembersihan patchcord/adapter FO atau cek bending di jalur ${sfp.name} sebelum putus.`,
            firstObservedAt: nextStreaks[driftFindingKey]!.firstObservedAt,
            streak: driftStreak,
          });
        }
      }

      // 4. Port flapping & recurring PPPoE auth-loop detection from rolling recent logs
      const logs = logsByRouter.get(router.id) ?? [];
      const flapBuckets = new Map<string, Set<string>>();
      const authCounts = new Map<string, number>();

      for (const entry of logs) {
        const tsMs = Date.parse(entry.timestamp);
        if (Number.isNaN(tsMs)) continue;
        const ageMs = nowMs - tsMs;
        if (ageMs < 0) continue;

        if (ageMs <= LINK_FLAP_WINDOW_MS && /link down/i.test(entry.message)) {
          const ifName = extractFlapInterfaceName(entry.message);
          if (ifName) {
            const set = flapBuckets.get(ifName) ?? new Set<string>();
            const hhmm = /^\[([^\]]+)\]/.exec(entry.message)?.[1] ?? entry.timestamp.slice(0, 19);
            set.add(hhmm);
            flapBuckets.set(ifName, set);
          }
        }

        if (ageMs <= AUTH_LOOP_WINDOW_MS && !isRadiusTimeoutMessage(entry.message)) {
          const isPppFail =
            entry.topics.some((t) => /pppoe|ppp/i.test(t)) && /authentication failed/i.test(entry.message);
          if (isPppFail) {
            const user = parseHotspotFailedLogin(entry);
            if (user && user !== 'unknown') {
              authCounts.set(user, (authCounts.get(user) ?? 0) + 1);
            }
          }
        }
      }

      for (const [ifName, eventsSet] of flapBuckets.entries()) {
        if (eventsSet.size >= 3) {
          findings.push({
            key: `link_flap:${router.id}:${ifName}`,
            category: 'link',
            severity: 'warning',
            routerId: router.id,
            routerName: router.name,
            agentName: router.agentName,
            title: `Port ${ifName} di ${router.name} sering putus-nyambung (${eventsSet.size}x/6j)`,
            detail: `Tercatat ${eventsSet.size} kejadian link down berbeda pada ${ifName} dalam 6 jam terakhir.`,
            recommendation: `Periksa modul SFP, konektor RJ45/FO, atau kestabilan listrik perangkat ujung di port ${ifName}.`,
            firstObservedAt: nowIso,
            streak: eventsSet.size,
          });
        }
      }

      for (const [user, count] of authCounts.entries()) {
        if (count >= 10) {
          findings.push({
            key: `auth_loop:${router.id}:${user}`,
            category: 'auth',
            severity: 'warning',
            routerId: router.id,
            routerName: router.name,
            agentName: router.agentName,
            title: `Dial PPPoE gagal berulang (${user} · ${count}x/1j)`,
            detail: `User PPPoE "${user}" di ${router.name} mengalami ${count}x gagal autentikasi dalam 1 jam (bukan RADIUS timeout).`,
            recommendation: `Cek masa aktif/status isolir user "${user}" di RLRadius atau pastikan user/password ONU tidak salah.`,
            firstObservedAt: nowIso,
            streak: count,
          });
        }
      }
    }

    this.profiles = nextProfiles;
    this.sfpBaselines = nextSfps;
    this.streaks = nextStreaks;
    this.currentFindings = findings;
    this.dirty = true;

    if (nowMs - this.lastFlushMs >= DEFAULT_FLUSH_INTERVAL_MS) {
      await this.flush(now);
    }
  }

  getCurrentFindings(): readonly ProactiveFinding[] {
    return this.currentFindings;
  }

  getActiveCmkAlerts(routerId: string): readonly string[] {
    if (!this.cmkProfile || this.cmkProfile.routerId !== routerId) return [];
    const alerts: string[] = [];
    if (this.cmkSatActive) {
      alerts.push(
        `🔥 TRAFIK CMK MENTOK ${this.cmkSaturationCapMbps}M (${this.cmkProfile.interfaceName}): Rx ${this.cmkProfile.lastRxMbps} / Tx ${this.cmkProfile.lastTxMbps} Mbps`,
      );
    }
    if (this.cmkDropActive) {
      alerts.push(
        `📉 TRAFIK CMK DROP TOTAL (${this.cmkProfile.interfaceName}): ${this.cmkProfile.lastTotalMbps} Mbps!`,
      );
    }
    return alerts;
  }

  /**
   * Continuously learns CMK primary uplink traffic per hour and detects TWO urgent conditions
   * in real time (every poll cycle):
   * 1) Sustained >= 95% ceiling saturation (e.g. >= 475 Mbps for 500 Mbps link across 5 polls)
   * 2) Total traffic drop (interface down or <= 2 Mbps total after carrying live traffic)
   */
  evaluateCmkRealtime(
    router: RouterDevice,
    tel: RouterTelemetry,
    now = new Date(),
    bypassHourlyInterval = false,
  ): readonly CmkWatchdogEvent[] {
    if (router.simulated || !tel.reachable) return [];
    const cmkIf = findPrimaryCmkInterface(router, tel.interfaces);
    if (!cmkIf) return [];

    const nowMs = now.getTime();
    const hourKey = String(now.getHours());
    const rxMbps = round1(cmkIf.rxMbps);
    const txMbps = round1(cmkIf.txMbps);
    const totalMbps = round1(rxMbps + txMbps);
    const maxDirMbps = Math.max(rxMbps, txMbps);

    if (cmkIf.running && totalMbps >= 15) {
      this.cmkLastLiveMbps = totalMbps;
    }

    const prevProf = this.cmkProfile;
    const prevBucket = prevProf?.hourly[hourKey];
    let nextHourly = prevProf?.hourly ?? {};
    if (bypassHourlyInterval || nowMs - this.cmkLastHourlySampleMs >= 55_000 || !prevBucket) {
      this.cmkLastHourlySampleMs = nowMs;
      const nextBucket: CmkHourlyBucket = prevBucket
        ? {
            avgRxMbps: round1(prevBucket.avgRxMbps * 0.88 + rxMbps * 0.12),
            avgTxMbps: round1(prevBucket.avgTxMbps * 0.88 + txMbps * 0.12),
            avgTotalMbps: round1(prevBucket.avgTotalMbps * 0.88 + totalMbps * 0.12),
            maxMbps: round1(Math.max(prevBucket.maxMbps, maxDirMbps)),
            samples: Math.min(9999, prevBucket.samples + 1),
          }
        : {
            avgRxMbps: rxMbps,
            avgTxMbps: txMbps,
            avgTotalMbps: totalMbps,
            maxMbps: maxDirMbps,
            samples: 1,
          };
      nextHourly = { ...nextHourly, [hourKey]: nextBucket };
      this.dirty = true;
    }

    const isNewPeak = !prevProf || maxDirMbps > prevProf.peakRxMbps;
    this.cmkProfile = {
      routerId: router.id,
      routerName: router.name,
      agentName: router.agentName,
      interfaceName: cmkIf.name,
      saturationCapMbps: this.cmkSaturationCapMbps,
      peakRxMbps: isNewPeak ? round1(rxMbps) : prevProf.peakRxMbps,
      peakTotalMbps: !prevProf || totalMbps > prevProf.peakTotalMbps ? totalMbps : prevProf.peakTotalMbps,
      peakHour: isNewPeak ? now.getHours() : prevProf.peakHour,
      lastRxMbps: rxMbps,
      lastTxMbps: txMbps,
      lastTotalMbps: totalMbps,
      hourly: nextHourly,
    };

    const events: CmkWatchdogEvent[] = [];
    const hourAvgTotal = nextHourly[hourKey]?.avgTotalMbps ?? totalMbps;
    const satThreshold = round1(this.cmkSaturationCapMbps * 0.95);
    const satRecoverThreshold = round1(this.cmkSaturationCapMbps * 0.84);

    // 1. Sustained 500 Mbps Saturation Watchdog
    const satKey = `cmk_saturated:${router.id}:${cmkIf.name}`;
    if (cmkIf.running && maxDirMbps >= satThreshold) {
      this.cmkSatStreak += 1;
      this.cmkSatOkStreak = 0;
      if (!this.cmkSatActive && this.cmkSatStreak >= CMK_SATURATION_CONFIRM_STREAK) {
        this.cmkSatActive = true;
        events.push({
          kind: 'saturated',
          key: satKey,
          routerId: router.id,
          routerName: router.name,
          agentName: router.agentName,
          interfaceName: cmkIf.name,
          headline: `TRAFIK CMK (${cmkIf.name}) MENTOK KAPASITAS ${this.cmkSaturationCapMbps} Mbps! Saat ini RX ${rxMbps} / TX ${txMbps} Mbps`,
          verificationNote: `Terpantau penuh ≥ ${satThreshold} Mbps selama ${this.cmkSatStreak}x cek berturut-turut (rata-rata jam ${String(now.getHours()).padStart(2, '0')}.00: ${hourAvgTotal} Mbps). Segera pertimbangkan aktivasi failover/split trafik atau upgrade kapasitas CMK.`,
        });
      }
    } else {
      this.cmkSatStreak = 0;
      if (this.cmkSatActive && cmkIf.running && maxDirMbps <= satRecoverThreshold) {
        this.cmkSatOkStreak += 1;
        if (this.cmkSatOkStreak >= REQUIRED_CONFIRM_STREAK) {
          this.cmkSatActive = false;
          this.cmkSatOkStreak = 0;
          events.push({
            kind: 'recovered',
            key: satKey,
            routerId: router.id,
            routerName: router.name,
            agentName: router.agentName,
            interfaceName: cmkIf.name,
            headline: `Trafik CMK (${cmkIf.name}) kembali lega di bawah batas penuh (${rxMbps}/${txMbps} Mbps)`,
            verificationNote: `Trafik turun di bawah ${satRecoverThreshold} Mbps selama 3x pemeriksaan.`,
          });
        }
      } else {
        this.cmkSatOkStreak = 0;
      }
    }

    // 2. Total Traffic Drop Watchdog (active 24/7 including night hours!)
    const dropKey = `cmk_total_drop:${router.id}:${cmkIf.name}`;
    const hadMeaningfulTraffic = (this.cmkProfile?.peakTotalMbps ?? 0) >= 20 || this.cmkLastLiveMbps >= 15;
    const isTotalDrop = !cmkIf.running || (totalMbps <= 2.0 && hadMeaningfulTraffic);
    if (isTotalDrop) {
      this.cmkDropStreak += 1;
      this.cmkDropOkStreak = 0;
      if (!this.cmkDropActive && this.cmkDropStreak >= REQUIRED_CONFIRM_STREAK) {
        this.cmkDropActive = true;
        const reason = !cmkIf.running ? `port ${cmkIf.name} DOWN/putus` : `trafik jatuh total ke ${totalMbps} Mbps`;
        events.push({
          kind: 'total_drop',
          key: dropKey,
          routerId: router.id,
          routerName: router.name,
          agentName: router.agentName,
          interfaceName: cmkIf.name,
          headline: `TRAFIK CMK (${cmkIf.name}) DROP TOTAL — ${reason} (sebelumnya ${this.cmkLastLiveMbps} Mbps)!`,
          verificationNote: `Terverifikasi ${this.cmkDropStreak}x berturut-turut (${reason}; rata-rata jam ${String(now.getHours()).padStart(2, '0')}.00: ${hourAvgTotal} Mbps). Segera cek BGP/Metro CMK atau alihkan jalur backup.`,
        });
      }
    } else {
      this.cmkDropStreak = 0;
      if (this.cmkDropActive && cmkIf.running && totalMbps >= 10.0) {
        this.cmkDropOkStreak += 1;
        if (this.cmkDropOkStreak >= REQUIRED_CONFIRM_STREAK) {
          this.cmkDropActive = false;
          this.cmkDropOkStreak = 0;
          events.push({
            kind: 'recovered',
            key: dropKey,
            routerId: router.id,
            routerName: router.name,
            agentName: router.agentName,
            interfaceName: cmkIf.name,
            headline: `Trafik CMK (${cmkIf.name}) kembali mengalir normal (${rxMbps}/${txMbps} Mbps)`,
            verificationNote: `Trafik CMK pulih stabil >= 10 Mbps selama 3x pemeriksaan.`,
          });
        }
      } else {
        this.cmkDropOkStreak = 0;
      }
    }

    return events;
  }

  private getEffectiveDailyCount(now = new Date()): number {
    return this.dailyDigestDate === localDateKey(now) ? this.dailyDigestCount : 0;
  }

  /**
   * Selects confirmed findings eligible for proactive WA dispatch under 4-layer anti-spam:
   * quiet hours (23:00-06:59), daily budget (<= 3/day), 2h global gap, and 6h per-key cooldown.
   */
  selectDispatchableFindings(now = new Date()): readonly ProactiveFinding[] {
    if (this.currentFindings.length === 0) return [];
    if (isProactiveQuietHour(now)) return [];
    if (this.getEffectiveDailyCount(now) >= this.maxDailyWaDigests) return [];

    const nowMs = now.getTime();
    if (this.lastGlobalDigestMs > 0 && nowMs - this.lastGlobalDigestMs < this.globalDigestGapMs) {
      return [];
    }

    return this.currentFindings.filter((f) => {
      const last = this.lastDispatchedByKey[f.key] ?? 0;
      return last === 0 || nowMs - last >= this.perFindingCooldownMs;
    });
  }

  async markDispatched(keys: readonly string[], now = new Date()): Promise<void> {
    if (keys.length === 0) return;
    const nowMs = now.getTime();
    const nextMap: Record<string, number> = { ...this.lastDispatchedByKey };
    for (const k of keys) {
      nextMap[k] = nowMs;
    }
    const today = localDateKey(now);
    const nextDailyCount = (this.dailyDigestDate === today ? this.dailyDigestCount : 0) + 1;

    this.lastDispatchedByKey = nextMap;
    this.lastGlobalDigestMs = nowMs;
    this.dailyDigestDate = today;
    this.dailyDigestCount = nextDailyCount;
    this.dirty = true;
    await this.flush(now);
  }

  buildChatKnowledgeContext(now = new Date()): SpvLearnedKnowledgeContext {
    const hourKey = String(now.getHours());
    const sfpList = Object.values(this.sfpBaselines);
    const sfpCountByRouter = new Map<string, number>();
    const sfpDriftWatch: {
      readonly routerName: string;
      readonly port: string;
      readonly baselineRxDbm: number;
      readonly currentRxDbm: number;
      readonly driftDb: number;
    }[] = [];

    for (const s of sfpList) {
      sfpCountByRouter.set(s.routerId, (sfpCountByRouter.get(s.routerId) ?? 0) + 1);
      const driftDb = round1(s.baselineRxDbm - s.lastRxDbm);
      if (driftDb >= 1.5 && s.lastRxDbm <= -19) {
        sfpDriftWatch.push({
          routerName: s.routerName,
          port: s.port,
          baselineRxDbm: s.baselineRxDbm,
          currentRxDbm: s.lastRxDbm,
          driftDb,
        });
      }
    }

    const routerBaselines = Object.values(this.profiles).map((p) => {
      const bucket = p.hourly[hourKey];
      return {
        routerName: p.routerName,
        agentName: p.agentName,
        avgCpuThisHourPct: bucket ? bucket.avgCpuPct : null,
        avgCpuSamples: bucket?.samples ?? 0,
        peakCpuPct: p.peakCpuPct,
        peakCpuHour: p.peakCpuHour,
        avgRamPct: p.avgRamPct,
        avgPingMs: p.avgPingMs,
        pingSamples: p.pingSamples,
        sfpCount: sfpCountByRouter.get(p.routerId) ?? 0,
      };
    });

    return {
      learnedRoutersCount: routerBaselines.length,
      routerBaselines,
      sfpDriftWatch: sfpDriftWatch.slice(0, 8),
      cmkTrafficProfile: this.cmkProfile
        ? {
            routerName: this.cmkProfile.routerName,
            interfaceName: this.cmkProfile.interfaceName,
            saturationCapMbps: this.cmkProfile.saturationCapMbps,
            currentRxMbps: this.cmkProfile.lastRxMbps,
            currentTxMbps: this.cmkProfile.lastTxMbps,
            avgTotalThisHourMbps: this.cmkProfile.hourly[hourKey]?.avgTotalMbps ?? null,
            peakRxMbps: this.cmkProfile.peakRxMbps,
            peakTotalMbps: this.cmkProfile.peakTotalMbps,
            peakHour: this.cmkProfile.peakHour,
            activeAlerts: this.getActiveCmkAlerts(this.cmkProfile.routerId),
          }
        : null,
      activeProactiveFindings: this.currentFindings,
      waBudget: {
        sentToday: this.getEffectiveDailyCount(now),
        maxPerDay: this.maxDailyWaDigests,
        quietHours: isProactiveQuietHour(now),
        minGapHours: round1(this.globalDigestGapMs / 3_600_000),
      },
    };
  }

  async flush(now = new Date()): Promise<void> {
    this.lastFlushMs = now.getTime();
    this.dirty = false;
    const payload: PersistedKnowledgeState = {
      updatedAt: now.toISOString(),
      profiles: this.profiles,
      sfpBaselines: this.sfpBaselines,
      cmkProfile: this.cmkProfile,
      lastDispatchedByKey: this.lastDispatchedByKey,
      lastGlobalDigestMs: this.lastGlobalDigestMs,
      dailyDigestDate: this.dailyDigestDate,
      dailyDigestCount: this.dailyDigestCount,
    };
    try {
      const tmpPath = `${this.filePath}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      await fs.rename(tmpPath, this.filePath);
    } catch {
      // Non-critical persistence errors should not interrupt polling
    }
  }
}
