import fs from 'node:fs/promises';
import path from 'node:path';
import type { RouterDevice, RouterTelemetry, SyslogEntry } from './types.js';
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
}

interface PersistedKnowledgeState {
  readonly updatedAt: string;
  readonly profiles: Readonly<Record<string, RouterResourceProfile>>;
  readonly sfpBaselines: Readonly<Record<string, SfpBaselineEntry>>;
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
const LINK_FLAP_WINDOW_MS = 6 * 3_600_000;
const AUTH_LOOP_WINDOW_MS = 3_600_000;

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

  private profiles: Readonly<Record<string, RouterResourceProfile>> = {};
  private sfpBaselines: Readonly<Record<string, SfpBaselineEntry>> = {};
  private streaks: Readonly<Record<string, { readonly count: number; readonly firstObservedAt: string }>> = {};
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
