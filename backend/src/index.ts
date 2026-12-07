import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod';
import dotenv from 'dotenv';
import { loadRouterInventory, saveRouterInventory } from './inventory.js';
import { ApprovalGateStore } from './approvalStore.js';
import { NocOrchestrator } from './orchestrator.js';
import { SecretVault } from './secretVault.js';
import { AdminAuthManager } from './auth.js';
import { AntigravityBridgeStore } from './antigravityBridge.js';
import { FonnteWhatsappNotifier } from './fonnteNotifier.js';
import {
  FonnteWebhookProcessor,
  verifyWebhookSecret,
  type FonnteIncomingPayload,
} from './fonnteWebhook.js';
import { TopologyStore } from './topologyStore.js';
import { AiMemoryStore } from './aiMemoryStore.js';
import { RscBackupManager } from './rscBackupManager.js';
import { TrafficPatternLearner } from './trafficPatternLearner.js';
import { SpvLearningEngine } from './spvLearningEngine.js';
import { NmsClient } from './nmsClient.js';
import { NmsToolSuite } from './nmsTools.js';
import { SyslogUdpServer, parseMikrotikSyslog } from './syslogReceiver.js';
import type { NocSnapshot } from './types.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DecisionBodySchema = z.object({
  actor: z.string().min(1).max(80).default('WebAdmin'),
});

const SimulateIncidentSchema = z.object({
  routerId: z.string().min(1),
  scenario: z.enum(['radius_timeout', 'bruteforce', 'wan_down', 'pppoe_stuck']),
});

const LoginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(128),
});

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newUsername: z.string().trim().min(2).max(64).optional(),
  newPassword: z.string().min(6, 'Password baru minimal 6 karakter').max(128),
});

const AskAgentSchema = z.object({
  question: z.string().trim().min(1).max(600),
  focusRouterId: z.string().trim().max(64).optional(),
});

const BridgeReportSchema = z.object({
  routerId: z.string().trim().min(1).max(64),
  briefing: z.string().trim().min(1).max(240),
  detailMessage: z.string().trim().min(1).max(2000),
  agentLabel: z.string().trim().min(1).max(80).optional(),
});

const AlertSettingsPatchSchema = z.object({
  waEnabled: z.boolean().optional(),
  waTarget: z
    .string()
    .trim()
    .max(120)
    .regex(/^[0-9,+\-@a-zA-Z._\s]*$/, 'Format nomor/grup WA tidak valid')
    .optional(),
  dailyReportEnabled: z.boolean().optional(),
  dailyReportHour: z.number().int().min(0).max(23).optional(),
  pingWarnMs: z.number().int().min(5).max(2000).optional(),
  pingCritMs: z.number().int().min(10).max(5000).optional(),
  extPingCritMs: z.number().int().min(20).max(5000).optional(),
  pingLossCritPct: z.number().int().min(5).max(100).optional(),
  pingConfirmCount: z.number().int().min(1).max(10).optional(),
  pppoeMassDropCount: z.number().int().min(5).max(500).optional(),
  sfpRxCritDbm: z.number().min(-40).max(-10).optional(),
  waChatEnabled: z.boolean().optional(),
  waAllowedSenders: z
    .array(
      z
        .string()
        .trim()
        .min(5)
        .max(64)
        .regex(/^[0-9+\-@a-zA-Z._\s]+$/, 'Format nomor/grup WA tidak valid'),
    )
    .max(50)
    .optional(),
  geminiModel: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Nama model Gemini tidak valid')
    .optional(),
  alertCooldownSec: z.number().int().min(60).max(86400).optional(),
});

const NewTopologyLinkSchema = z.object({
  fromRouterId: z.string().trim().min(1).max(64),
  fromInterface: z.string().trim().max(64).default(''),
  toRouterId: z.string().trim().min(1).max(64),
  toInterface: z.string().trim().max(64).default(''),
  label: z.string().trim().max(80).optional(),
  fiberType: z.enum(['backbone', 'vlan', 'olt', 'backup']).default('backbone'),
  color: z.string().trim().max(24).optional(),
});

const TopologyPositionsSchema = z.object({
  positions: z
    .array(
      z.object({
        routerId: z.string().trim().min(1).max(64),
        x: z.number().min(0).max(2000),
        y: z.number().min(0).max(2000),
      }),
    )
    .max(40),
});

const NewMemoryFactSchema = z.object({
  text: z.string().trim().min(4).max(450),
  topic: z.string().trim().max(60).optional(),
});

const TestWaSchema = z.object({
  target: z
    .string()
    .trim()
    .max(120)
    .regex(/^[0-9,+\-@a-zA-Z._\s]*$/, 'Format nomor/grup WA tidak valid')
    .optional(),
});

const InterfacePingConfigSchema = z
  .object({
    interfaceName: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9._:/\s-]+$/, 'Nama interface tidak valid'),
    target: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9._:,\s-]+$/, 'Target IP/host ping tidak valid'),
    warnMs: z.number().int().min(5).max(2000).optional(),
    critMs: z.number().int().min(10).max(5000).optional(),
  })
  .nullable();

const RouterUpdateSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  agentName: z.string().trim().min(1).max(64).optional(),
  dutyRole: z.enum(['backbone_master', 'link_guard', 'core_vlan_watchdog', 'bras_gateway', 'branch_dist']).optional(),
  dutyLabel: z.string().trim().max(90).optional(),
  watchedInterfaces: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(64)
        .regex(/^[a-zA-Z0-9._:/\s-]+$/, 'Nama interface tidak valid'),
    )
    .max(20)
    .optional(),
  trafficDropThresholdPct: z.number().int().min(10).max(95).optional(),
  minTrafficMbps: z.number().min(0).max(10000).optional(),
  interfacePing: InterfacePingConfigSchema.optional(),
  customPrompt: z.string().trim().max(600).optional(),
  host: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[a-zA-Z0-9._:-]+$/, 'Alamat host/IP tidak valid')
    .optional(),
  backupHost: z
    .string()
    .trim()
    .max(128)
    .regex(/^[a-zA-Z0-9._:-]*$/, 'IP Backup VPN tidak valid')
    .optional(),
  port: z.number().int().min(1).max(65535).optional(),
  useTls: z.boolean().optional(),
  routerOsVersion: z.enum(['v6', 'v7']).optional(),
  readUsername: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Username MikroTik tidak valid')
    .optional(),
  readPassword: z.string().max(128).optional(),
  clearReadPassword: z.boolean().optional(),
  simulated: z.boolean().optional(),
});

const NewRouterSchema = z.object({
  name: z.string().trim().min(1).max(80),
  deviceModel: z.string().trim().max(80).optional(),
  host: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[a-zA-Z0-9._:-]+$/, 'Alamat host/IP tidak valid'),
  port: z.number().int().min(1).max(65535).default(8728),
  useTls: z.boolean().default(false),
  routerOsVersion: z.enum(['v6', 'v7']).default('v7'),
  role: z.enum(['core', 'bras', 'branch']).default('branch'),
  room: z.enum(['core', 'security', 'distribusi']).default('distribusi'),
  agentName: z.string().trim().max(64).optional(),
  readUsername: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Username MikroTik tidak valid')
    .default('noc_readonly'),
  readPassword: z.string().max(128).optional(),
  simulated: z.boolean().default(true),
});

function createWriteRateLimiter(maxPerMinute = 90) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip ?? 'local';
    const now = Date.now();
    const windowStart = now - 60_000;
    const recent = (hits.get(key) ?? []).filter((ts) => ts > windowStart);
    if (recent.length >= maxPerMinute) {
      res.status(429).json({ success: false, error: 'Terlalu banyak permintaan, coba lagi dalam 1 menit' });
      return;
    }
    hits.set(key, [...recent, now]);
    next();
  };
}

function resolveStaticDir(): string | null {
  const candidates = [
    process.env.STATIC_DIR ? path.resolve(process.env.STATIC_DIR) : null,
    path.resolve(__dirname, '../../frontend/dist'),
    path.resolve(process.cwd(), '../frontend/dist'),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return null;
}

export async function createNocServer() {
  const dataDir = process.env.NOC_DATA_DIR ?? path.resolve(process.cwd(), 'data');
  const routersPath = path.join(dataDir, 'routers.json');
  const approvalsPath = path.join(dataDir, 'approvals.json');

  const secretVault = new SecretVault(dataDir);
  await secretVault.init();

  const authManager = new AdminAuthManager(dataDir, secretVault.getSigningMaterial());
  const configuredAdminUser = (process.env.NOC_ADMIN_USER ?? 'admin').trim() || 'admin';
  const configuredAdminPass = (process.env.NOC_ADMIN_PASS ?? '').trim();
  const bootstrapPass = configuredAdminPass || crypto.randomBytes(9).toString('base64url');
  const seededFreshAdmin = await authManager.init(configuredAdminUser, bootstrapPass);
  if (seededFreshAdmin && !configuredAdminPass) {
    console.log(`[AI-NOC] Akun admin awal dibuat -> username: ${configuredAdminUser} | password: ${bootstrapPass}`);
    console.log(`[AI-NOC] Segera ubah password admin melalui menu Akun di Dashboard Web.`);
  }

  const aiBridge = new AntigravityBridgeStore(dataDir);
  await aiBridge.init();

  const topologyStore = new TopologyStore(dataDir);
  await topologyStore.init();

  const aiMemoryStore = new AiMemoryStore(dataDir);
  await aiMemoryStore.init();

  const trafficPatternLearner = new TrafficPatternLearner(dataDir);
  await trafficPatternLearner.init();

  const spvLearningEngine = new SpvLearningEngine(dataDir);
  await spvLearningEngine.init();

  const nmsClient = new NmsClient();
  const nmsTools = new NmsToolSuite(nmsClient);

  const rscRootDir = process.env.NOC_RSC_DIR ?? path.resolve(dataDir, '../mikrotik-rsc');
  const rscBackupManager = new RscBackupManager({
    rscRootDir,
    appDataDir: dataDir,
  });
  await rscBackupManager.init();

  const fonnteNotifier = new FonnteWhatsappNotifier(
    dataDir,
    process.env.FONNTE_TOKEN ?? '',
    process.env.FONNTE_TARGET ?? '',
    process.env.PING_WARN_MS ? Number(process.env.PING_WARN_MS) : undefined,
    process.env.PING_CRIT_MS ? Number(process.env.PING_CRIT_MS) : undefined,
  );
  await fonnteNotifier.init();

  const externalPingTargets = (process.env.PING_EXTERNAL_TARGETS ?? '1.1.1.1,8.8.8.8')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const routers = await loadRouterInventory(routersPath);
  const approvalStore = new ApprovalGateStore(approvalsPath, 30);
  await approvalStore.init();

  const clients = new Set<WebSocket>();
  const broadcastSnapshot = (snapshot: NocSnapshot) => {
    const payload = JSON.stringify({ type: 'NOC_SNAPSHOT', data: snapshot });
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  };

  const orchestrator = new NocOrchestrator({
    routers,
    approvalStore,
    nocServerIp: process.env.NOC_SERVER_IP ?? '192.168.88.10',
    telegramToken: process.env.TELEGRAM_BOT_TOKEN ?? '',
    telegramChatId: process.env.TELEGRAM_CHAT_ID ?? '',
    onBroadcast: broadcastSnapshot,
    onPersistRouters: (nextRouters) => saveRouterInventory(routersPath, nextRouters),
    secretVault,
    aiBridge,
    fonnteNotifier,
    topologyStore,
    aiMemoryStore,
    rscBackupManager,
    trafficPatternLearner,
    spvLearningEngine,
    nmsTools,
    externalPingTargets,
  });

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: '64kb' }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  const adminToken = (process.env.NOC_ADMIN_TOKEN ?? '').trim();
  const writeLimiter = createWriteRateLimiter(90);

  const isAuthorizedRequest = (req: http.IncomingMessage): string | null => {
    const session = authManager.verifyCookieHeader(req.headers.cookie);
    if (session) return session.u;
    if (adminToken) {
      const provided =
        String(req.headers['x-noc-token'] ?? '') ||
        String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const a = Buffer.from(provided);
      const b = Buffer.from(adminToken);
      if (a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b)) {
        return 'api-token';
      }
    }
    return null;
  };

  const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
    const user = isAuthorizedRequest(req);
    if (!user) {
      res.status(401).json({ success: false, error: 'Silakan login sebagai Admin NOC terlebih dahulu' });
      return;
    }
    (req as Request & { nocUser?: string }).nocUser = user;
    next();
  };

  // --- Public health & auth endpoints ---
  app.get('/api/health', (_req, res) => {
    res.json({
      success: true,
      data: {
        status: 'ok',
        authRequired: true,
        routersMonitored: orchestrator.getRouters().length,
        liveRouters: orchestrator.getRouters().filter((r) => !r.simulated).length,
        uptimeSec: Math.round(process.uptime()),
        timestamp: new Date().toISOString(),
      },
    });
  });

  app.get('/api/auth/me', (req, res) => {
    const user = isAuthorizedRequest(req);
    res.json({
      success: true,
      data: {
        authenticated: Boolean(user),
        username: user ?? null,
      },
    });
  });

  app.post('/api/auth/login', writeLimiter, (req, res) => {
    try {
      const { username, password } = LoginSchema.parse(req.body ?? {});
      const check = authManager.verifyLogin(username, password, req.ip ?? 'local');
      if (!check.ok) {
        res.status(401).json({ success: false, error: check.error ?? 'Login gagal' });
        return;
      }
      const token = authManager.issueSessionToken(authManager.getUsername());
      res.setHeader('Set-Cookie', authManager.buildSetCookieHeader(token));
      res.json({
        success: true,
        data: { authenticated: true, username: authManager.getUsername() },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Format login tidak valid';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.setHeader('Set-Cookie', authManager.buildClearCookieHeader());
    res.json({ success: true });
  });

  app.post('/api/auth/change-password', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const body = ChangePasswordSchema.parse(req.body ?? {});
      await authManager.changeCredentials(body.currentPassword, body.newUsername ?? authManager.getUsername(), body.newPassword);
      const token = authManager.issueSessionToken(authManager.getUsername());
      res.setHeader('Set-Cookie', authManager.buildSetCookieHeader(token));
      res.json({
        success: true,
        data: { username: authManager.getUsername() },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal mengubah password admin';
      res.status(400).json({ success: false, error: message });
    }
  });

  // --- Protected NOC API endpoints ---
  app.get('/api/snapshot', requireAdmin, (_req, res) => {
    res.json({
      success: true,
      data: orchestrator.buildSnapshot(),
    });
  });

  app.get('/api/routers', requireAdmin, (_req, res) => {
    res.json({
      success: true,
      data: orchestrator.getPublicRouters(),
    });
  });

  app.get('/api/approvals', requireAdmin, (_req, res) => {
    res.json({
      success: true,
      data: orchestrator.getApprovals(),
    });
  });

  app.get('/api/logs', requireAdmin, (_req, res) => {
    res.json({
      success: true,
      data: orchestrator.getGlobalLogs(),
    });
  });

  app.post('/api/poll-now', writeLimiter, requireAdmin, async (_req, res) => {
    try {
      await orchestrator.pollAllRouters();
      res.json({ success: true, data: orchestrator.buildSnapshot() });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menjalankan poll';
      res.status(500).json({ success: false, error: message });
    }
  });

  app.post('/api/ping-now', writeLimiter, requireAdmin, async (_req, res) => {
    try {
      await orchestrator.runPingSweep();
      res.json({ success: true, data: orchestrator.buildSnapshot() });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menjalankan test ping';
      res.status(500).json({ success: false, error: message });
    }
  });

  app.get('/api/alerts/settings', requireAdmin, (_req, res) => {
    res.json({
      success: true,
      data: orchestrator.getAlertSettings() ?? null,
    });
  });

  app.put('/api/alerts/settings', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const patch = AlertSettingsPatchSchema.parse(req.body ?? {});
      const updated = await orchestrator.updateAlertSettings(patch);
      res.json({
        success: true,
        data: {
          settings: updated,
          snapshot: orchestrator.buildSnapshot(),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal memperbarui pengaturan alert';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/alerts/test-wa', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const { target } = TestWaSchema.parse(req.body ?? {});
      const result = await orchestrator.sendTestWhatsapp(target);
      if (!result.ok) {
        res.status(400).json({ success: false, error: result.detail });
        return;
      }
      res.json({ success: true, data: result });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal mengirim tes WhatsApp';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/routers', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const input = NewRouterSchema.parse(req.body ?? {});
      const created = await orchestrator.addRouter(input);
      res.status(201).json({
        success: true,
        data: {
          routerId: created.id,
          snapshot: orchestrator.buildSnapshot(),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menambahkan router';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.put('/api/routers/:id', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const patch = RouterUpdateSchema.parse(req.body ?? {});
      const updated = await orchestrator.updateRouter(String(req.params.id), patch);
      res.json({
        success: true,
        data: {
          routerId: updated.id,
          snapshot: orchestrator.buildSnapshot(),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal memperbarui konfigurasi router';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.delete('/api/routers/:id', writeLimiter, requireAdmin, async (req, res) => {
    try {
      await orchestrator.deleteRouter(String(req.params.id));
      res.json({
        success: true,
        data: { snapshot: orchestrator.buildSnapshot() },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menghapus router';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/routers/:id/test', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const override = RouterUpdateSchema.parse(req.body ?? {});
      const telemetry = await orchestrator.testRouterConnection(String(req.params.id), override);
      res.json({ success: true, data: telemetry });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menguji koneksi router';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/approvals/:id/approve', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const body = DecisionBodySchema.parse(req.body ?? {});
      const ticket = await orchestrator.approveAndExecute(String(req.params.id), body.actor);
      res.json({ success: true, data: ticket });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menyetujui tiket';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/approvals/:id/reject', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const body = DecisionBodySchema.parse(req.body ?? {});
      const ticket = await orchestrator.rejectProposal(String(req.params.id), body.actor);
      res.json({ success: true, data: ticket });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menolak tiket';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/spv/ask', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const { question, focusRouterId } = AskAgentSchema.parse(req.body ?? {});
      const result = await orchestrator.askSpvNoc(question, focusRouterId);
      res.json({
        success: true,
        data: {
          ...result,
          snapshot: orchestrator.buildSnapshot(),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menghubungi SPV NOC';
      res.status(400).json({ success: false, error: message });
    }
  });

  const fonnteWebhook = new FonnteWebhookProcessor();
  const fonnteWebhookSecret = (process.env.FONNTE_WEBHOOK_SECRET ?? '').trim();

  app.get('/api/alerts/webhook-info', requireAdmin, (_req, res) => {
    res.json({
      success: true,
      data: {
        configured: fonnteWebhookSecret.length > 0,
        webhookPath: fonnteWebhookSecret ? `/api/webhooks/fonnte/${fonnteWebhookSecret}` : null,
      },
    });
  });

  // Public Webhook Endpoint for Fonnte incoming WhatsApp messages (protected by secret URL + sender whitelist + dot prefix)
  app.post('/api/webhooks/fonnte/:secret', writeLimiter, (req, res) => {
    if (!fonnteWebhookSecret || !verifyWebhookSecret(String(req.params.secret ?? ''), fonnteWebhookSecret)) {
      res.status(403).json({ success: false, error: 'Webhook secret tidak valid' });
      return;
    }
    const settings = fonnteNotifier.getSettings();
    const outcome = fonnteWebhook.handleIncoming({
      payload: (req.body ?? {}) as FonnteIncomingPayload,
      waChatEnabled: settings.waChatEnabled !== false,
      allowedSenders: settings.waAllowedSenders ?? [],
      fallbackTarget: settings.waTarget,
      onAskSpv: (prompt, actor) => orchestrator.askSpvNoc(prompt, undefined, actor),
      onReplyWa: (target, message, inboxId) => fonnteNotifier.sendRaw(target, message, inboxId),
    });
    res.json({ success: true, data: outcome });
  });

  app.post('/api/spv/send-summary-wa', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const { target } = TestWaSchema.parse(req.body ?? {});
      const result = await orchestrator.sendSpvSummaryWhatsapp(target);
      if (!result.ok) {
        res.status(400).json({ success: false, error: result.detail });
        return;
      }
      res.json({
        success: true,
        data: {
          ...result,
          snapshot: orchestrator.buildSnapshot(),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal mengirim laporan SPV ke WA';
      res.status(400).json({ success: false, error: message });
    }
  });

  // --- Interactive Manual Fiber Topology CRUD ---
  app.post('/api/topology/links', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const input = NewTopologyLinkSchema.parse(req.body ?? {});
      const link = await orchestrator.addTopologyLink(input);
      res.status(201).json({
        success: true,
        data: { link, snapshot: orchestrator.buildSnapshot() },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menambahkan kabel topologi';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.delete('/api/topology/links/:id', writeLimiter, requireAdmin, async (req, res) => {
    try {
      await orchestrator.deleteTopologyLink(String(req.params.id));
      res.json({ success: true, data: { snapshot: orchestrator.buildSnapshot() } });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menghapus kabel topologi';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.put('/api/topology/positions', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const { positions } = TopologyPositionsSchema.parse(req.body ?? {});
      await orchestrator.saveTopologyPositions(positions);
      res.json({ success: true, data: { snapshot: orchestrator.buildSnapshot() } });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menyimpan posisi peta topologi';
      res.status(400).json({ success: false, error: message });
    }
  });

  // --- Long-Term AI Learning Memory CRUD ---
  app.post('/api/memory/facts', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const { text, topic } = NewMemoryFactSchema.parse(req.body ?? {});
      const actor = (req as Request & { nocUser?: string }).nocUser ?? 'Admin NOC';
      const fact = await orchestrator.addAiMemoryFact(text, actor, topic ?? 'SOP & Topologi');
      res.status(201).json({
        success: true,
        data: { fact, snapshot: orchestrator.buildSnapshot() },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menyimpan memori AI';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.delete('/api/memory/facts/:id', writeLimiter, requireAdmin, async (req, res) => {
    try {
      await orchestrator.deleteAiMemoryFact(String(req.params.id));
      res.json({ success: true, data: { snapshot: orchestrator.buildSnapshot() } });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menghapus memori AI';
      res.status(400).json({ success: false, error: message });
    }
  });

  // --- Instant Customer Lookup (PPPoE & Hotspot across all live routers) ---
  app.get('/api/customers/search', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (rawQ.length < 2 || rawQ.length > 64) {
        res.status(400).json({ success: false, error: 'Masukkan minimal 2 karakter (nama user, IP, atau MAC)' });
        return;
      }
      const result = await orchestrator.lookupCustomer(rawQ);
      res.json({ success: true, data: result });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal mencari sesi pelanggan';
      res.status(400).json({ success: false, error: message });
    }
  });

  // --- ADT Monitoring NMS (Same-Host Loopback OLT HiOSO/HSGQ + GenieACS Modem) ---
  const NmsRebootSchema = z.object({
    query: z.string().trim().min(2).max(80),
  });
  const NmsWifiUpdateSchema = z.object({
    query: z.string().trim().min(2).max(80),
    ssid: z.string().trim().max(32).optional(),
    password: z.string().max(63).optional(),
  });

  app.get('/api/nms/health', requireAdmin, async (_req, res) => {
    try {
      if (!nmsTools.isConfigured) {
        res.json({
          success: true,
          data: {
            configured: false,
            pendingActions: [],
            summary: null,
          },
        });
        return;
      }
      const { summary } = await nmsTools.cekGangguanJaringan();
      res.json({
        success: true,
        data: {
          configured: true,
          summary,
          pendingActions: nmsTools.listPendingActions(),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menghubungi ADT Monitoring NMS';
      res.status(502).json({ success: false, error: message });
    }
  });

  app.get('/api/nms/customers', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (rawQ.length < 2 || rawQ.length > 80) {
        res.status(400).json({ success: false, error: 'Masukkan minimal 2 karakter (nama, PPPoE, atau MAC)' });
        return;
      }
      const result = await nmsTools.cekPelanggan(rawQ);
      res.json({ success: true, data: result });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal mencari pelanggan di ADT Monitoring NMS';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.get('/api/nms/wifi', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (rawQ.length < 2 || rawQ.length > 80) {
        res.status(400).json({ success: false, error: 'Masukkan minimal 2 karakter (nama, PPPoE, atau MAC)' });
        return;
      }
      const result = await nmsTools.cekPerangkatWifi(rawQ);
      res.json({ success: true, data: result });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal mengambil data Wi-Fi GenieACS';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/nms/refresh', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const host = typeof req.body?.host === 'string' && req.body.host.trim() ? req.body.host.trim() : undefined;
      await nmsTools.refreshOlts(host);
      const { summary } = await nmsTools.cekGangguanJaringan();
      res.json({
        success: true,
        data: { configured: true, summary, pendingActions: nmsTools.listPendingActions() },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal refresh OLT ADT Monitoring';
      res.status(502).json({ success: false, error: message });
    }
  });

  app.get('/api/nms/onu-detail', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const host = typeof req.query.host === 'string' ? req.query.host.trim() : '';
      const mac = typeof req.query.mac === 'string' ? req.query.mac.trim() : '';
      const index = typeof req.query.index === 'string' ? req.query.index.trim() : '';
      const rawDays = typeof req.query.days === 'string' ? req.query.days.trim() : '7';
      const days: 'hour' | '1' | '7' = rawDays === 'hour' || rawDays === '1' ? rawDays : '7';
      if (!host || !mac || !index) {
        res.status(400).json({ success: false, error: 'Parameter host, mac, dan index wajib diisi' });
        return;
      }
      const detail = await nmsTools.getOnuDetail(host, mac, index, days);
      res.json({ success: true, data: detail });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal mengambil detail riwayat RX ONU';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/nms/actions/reboot', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const { query } = NmsRebootSchema.parse(req.body ?? {});
      const actor = (req as Request & { nocUser?: string }).nocUser ?? 'Admin NOC';
      const result = await nmsTools.requestRebootModem(query, actor);
      res.json({
        success: true,
        data: { ...result, pendingActions: nmsTools.listPendingActions() },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal verifikasi reboot modem';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/nms/actions/wifi', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const body = NmsWifiUpdateSchema.parse(req.body ?? {});
      const actor = (req as Request & { nocUser?: string }).nocUser ?? 'Admin NOC';
      const result = await nmsTools.requestUbahWifi({
        query: body.query,
        ssid: body.ssid,
        password: body.password,
        requestedBy: actor,
      });
      res.json({
        success: true,
        data: { ...result, pendingActions: nmsTools.listPendingActions() },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menyiapkan perubahan Wi-Fi modem';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/nms/actions/:id/confirm', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const actor = (req as Request & { nocUser?: string }).nocUser ?? 'Admin NOC';
      const result = await nmsTools.confirmPendingAction(String(req.params.id ?? ''), actor);
      res.json({
        success: result.ok,
        data: { ...result, pendingActions: nmsTools.listPendingActions() },
        ...(result.ok ? {} : { error: result.formattedText }),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal mengeksekusi aksi NMS';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/nms/actions/:id/cancel', writeLimiter, requireAdmin, (req, res) => {
    const result = nmsTools.cancelPendingAction(String(req.params.id ?? ''));
    res.json({
      success: true,
      data: { ...result, pendingActions: nmsTools.listPendingActions() },
    });
  });

  // --- MikroTik .rsc Auto-Backup Vault (Stored in separate mikrotik-rsc/ folder) ---
  app.post('/api/backups/rsc/run', writeLimiter, requireAdmin, async (_req, res) => {
    try {
      const summary = await orchestrator.runRscBackupNow();
      res.json({
        success: true,
        data: { summary, snapshot: orchestrator.buildSnapshot() },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menjalankan backup .rsc';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.get('/api/backups/rsc/files/:fileName', requireAdmin, async (req, res) => {
    const fileName = String(req.params.fileName ?? '').trim();
    if (!/^[a-zA-Z0-9._-]+\.rsc$/.test(fileName)) {
      res.status(400).json({ success: false, error: 'Nama file .rsc tidak valid' });
      return;
    }
    const content = await orchestrator.readRscFileContent(fileName);
    if (content === null) {
      res.status(404).json({ success: false, error: 'File .rsc belum tersedia' });
      return;
    }
    if (req.query.download === '1') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.send(content);
      return;
    }
    res.json({ success: true, data: { fileName, content } });
  });

  app.post('/api/agents/:id/ask', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const { question } = AskAgentSchema.parse(req.body ?? {});
      const result = await orchestrator.askSpvNoc(question, String(req.params.id));
      res.json({
        success: true,
        data: {
          ...result,
          snapshot: orchestrator.buildSnapshot(),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menghubungi SPV NOC';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/bridge/antigravity/report', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const body = BridgeReportSchema.parse(req.body ?? {});
      await orchestrator.pushAntigravityReport(body.routerId, body.briefing, body.detailMessage, body.agentLabel);
      res.json({
        success: true,
        data: { snapshot: orchestrator.buildSnapshot() },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal mengirim laporan Antigravity Bridge';
      res.status(400).json({ success: false, error: message });
    }
  });

  app.post('/api/simulate-incident', writeLimiter, requireAdmin, async (req, res) => {
    try {
      const { routerId, scenario } = SimulateIncidentSchema.parse(req.body ?? {});
      const router = orchestrator.getRouters().find((r) => r.id === routerId);
      if (!router) {
        res.status(404).json({ success: false, error: 'Router tidak ditemukan' });
        return;
      }

      const rawMessages: Record<typeof scenario, string> = {
        radius_timeout: '<27>pppoe,ppp,error <0fea>: user "pelanggan_momonet01" authentication failed - radius timeout',
        bruteforce: '<34>system,error,critical login failure for user admin from 185.220.101.42 via ssh',
        wan_down: '<27>interface,warning,error sfp-sfpplus1-ISP link down',
        pppoe_stuck: '<28>pppoe,ppp,error <pelanggan_corp_01>: peer is not responding',
      };

      const entry = parseMikrotikSyslog(rawMessages[scenario], router.host, () => router.id);
      await orchestrator.ingestSyslog(entry);
      res.json({ success: true, data: orchestrator.buildSnapshot() });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Simulasi gagal';
      res.status(400).json({ success: false, error: message });
    }
  });

  const staticDir = resolveStaticDir();
  if (staticDir) {
    app.use(express.static(staticDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/ws') {
        next();
        return;
      }
      res.sendFile(path.join(staticDir, 'index.html'));
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    const user = isAuthorizedRequest(req);
    if (!user) {
      ws.close(4001, 'Unauthorized');
      return;
    }
    clients.add(ws);
    ws.send(JSON.stringify({ type: 'NOC_SNAPSHOT', data: orchestrator.buildSnapshot() }));
    ws.on('close', () => {
      clients.delete(ws);
    });
  });

  const syslogPort = Number(process.env.SYSLOG_UDP_PORT ?? '5514');
  const syslogServer = new SyslogUdpServer(
    syslogPort,
    (ip, hostname) => orchestrator.resolveRouterIdBySource(ip, hostname),
    (entry) => {
      void orchestrator.ingestSyslog(entry);
    },
  );

  const shutdown = async () => {
    orchestrator.stop();
    for (const ws of clients) {
      ws.close();
    }
    wss.close();
    await syslogServer.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return { app, server, wss, orchestrator, syslogServer, syslogPort, staticDir, authManager, shutdown };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  process.on('unhandledRejection', (reason) => {
    console.error('[AI-NOC] Unhandled promise rejection (ditahan agar layanan tetap hidup):', reason);
  });
  const httpPort = Number(process.env.PORT ?? '8090');
  createNocServer()
    .then(async ({ server, orchestrator, syslogServer, syslogPort, staticDir, shutdown }) => {
      await syslogServer.start();
      server.listen(httpPort, '0.0.0.0', () => {
        console.log(`[AI-NOC] HTTP, Web UI & WebSocket server aktif di 0.0.0.0:${httpPort}`);
        console.log(`[AI-NOC] MikroTik Syslog UDP receiver aktif di 0.0.0.0:${syslogPort}`);
        if (staticDir) {
          console.log(`[AI-NOC] Menyajikan Kantor 3D statis dari: ${staticDir}`);
        }
      });
      // Start live polling & ping loops right after HTTP port binds (eliminates startup 502 delay)
      void orchestrator.start(Number(process.env.POLL_INTERVAL_MS ?? '3000'));

      const handleSignal = (sig: string) => {
        console.log(`[AI-NOC] Menerima ${sig}, menutup layanan secara bersih…`);
        void shutdown().finally(() => process.exit(0));
      };
      process.once('SIGINT', () => handleSignal('SIGINT'));
      process.once('SIGTERM', () => handleSignal('SIGTERM'));
    })
    .catch((err) => {
      console.error('[AI-NOC] Gagal memulai server:', err);
      process.exit(1);
    });
}
