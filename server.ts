import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import type { Request, Response } from 'express';
import {
  ActivityType,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
} from 'discord.js';
import { buildViennaSlashCommands } from './bot/commands.ts';
import {
  handleGuildMemberAdd,
  handleGuildMemberRemove,
  handleInteractionCreate,
  handleMessageCreate,
  publishManualProductCard,
  refreshSavedPanelsOnStartup,
  syncGuildInviteCache,
} from './bot/handlers.ts';
import {
  DEFAULT_APPLICATION_ID,
  DEFAULT_GUILD_ID,
  ensureGuildData,
  loadStore,
  saveStore,
} from './bot/store.ts';
import type { PersistedStore } from './bot/store.ts';
import { applyDeclarativeUpdate, buildExportBundle } from './bot/importer.ts';
import { isSafeHttpsUrl, resolveImageOrPinterestUrl } from './bot/utils.ts';
import type {
  ActivityKind,
  ActivityLogEntry,
  AutoModConfig,
  AutoModRuleKey,
  AutoResponderRule,
  BotConnectionState,
  BotSettings,
  BotStatusSnapshot,
  CustomCommand,
  GuildSummary,
  GuildViennaData,
  LogCategory,
  ManualProduct,
  MatchType,
  PresenceStatus,
  PunishmentType,
} from './src/types.ts';

const PORT = Number(process.env.PORT) || 3000;
const SERVER_STARTED_AT = Date.now();

let store: PersistedStore = loadStore();
const activityLogs: ActivityLogEntry[] = [];

function pushLog(type: LogCategory, summary: string, detail: string): void {
  activityLogs.unshift({
    id: crypto.randomUUID(),
    timestamp: Date.now(),
    type,
    summary,
    detail,
  });
  if (activityLogs.length > 80) {
    activityLogs.length = 80;
  }
}

let client: Client | null = null;
let botState: BotConnectionState = 'disconnected';
let botError: string | null = null;
let botReadyAt: number | null = null;
let slashCommandsRegistered = 0;
let privilegedIntentsFallback = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let botStartChain: Promise<void> = Promise.resolve();

function getTokenFromEnv(): string {
  return (process.env.DISCORD_BOT_TOKEN || process.env.DISCORD_TOKEN || '').trim();
}

function mapActivityType(kind: ActivityKind): ActivityType {
  switch (kind) {
    case 'Playing':
      return ActivityType.Playing;
    case 'Listening':
      return ActivityType.Listening;
    case 'Competing':
      return ActivityType.Competing;
    case 'Watching':
    default:
      return ActivityType.Watching;
  }
}

function applyBotPresence(): void {
  if (!client?.user) return;
  try {
    client.user.setPresence({
      status: store.settings.presenceStatus,
      activities: store.settings.activityText.trim()
        ? [
            {
              name: store.settings.activityText.trim(),
              type: mapActivityType(store.settings.activityType),
            },
          ]
        : [],
    });
  } catch {
    // Ignore transient presence errors
  }
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (days > 0) return `${days}h ${hours}j ${minutes}m`;
  if (hours > 0) return `${hours}j ${minutes}m ${seconds}d`;
  if (minutes > 0) return `${minutes}m ${seconds}d`;
  return `${seconds}d`;
}

const runtimeCtx = {
  getStore: () => store,
  setStore: (next: PersistedStore) => {
    store = next;
  },
  pushLog,
  getUptimeString: () => formatDuration(botReadyAt ? Date.now() - botReadyAt : Date.now() - SERVER_STARTED_AT),
};

async function registerSlashCommands(token: string, clientId: string): Promise<void> {
  const definitions = buildViennaSlashCommands().map((cmd) => cmd.toJSON());
  const rest = new REST({ version: '10' }).setToken(token);
  const guildId = (process.env.DISCORD_GUILD_ID ?? '').trim() || DEFAULT_GUILD_ID;
  const appId =
    (process.env.DISCORD_APPLICATION_ID ?? '').trim() ||
    store.guilds[guildId]?.applicationId ||
    DEFAULT_APPLICATION_ID ||
    clientId;

  if (guildId) {
    await rest.put(Routes.applicationGuildCommands(appId, guildId), { body: definitions });
    pushLog('system', 'Guild slash command tersinkron', `${definitions.length} perintah Vienna aktif di server ${guildId}`);
  } else {
    await rest.put(Routes.applicationCommands(appId), { body: definitions });
    pushLog('system', 'Global slash command tersinkron', `${definitions.length} perintah Vienna siap dipakai`);
  }
  slashCommandsRegistered = definitions.length;
}

function parseHexColor(hex: string): number {
  const cleaned = hex.replace('#', '');
  const parsed = Number.parseInt(cleaned, 16);
  return Number.isNaN(parsed) ? 0x4f46e5 : parsed;
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  const token = getTokenFromEnv();
  if (!token) return;
  const delayMs = Math.min(30000, 3000 * Math.pow(2, Math.min(reconnectAttempt, 4)));
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void startDiscordBot(false);
  }, delayMs);
}

async function destroyDiscordClient(): Promise<void> {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (client) {
    try {
      client.removeAllListeners();
      await client.destroy();
    } catch {
      // Ignore cleanup errors
    }
    client = null;
  }
}

async function startDiscordBot(useBasicIntentsOnly: boolean): Promise<void> {
  const run = botStartChain.then(() => startDiscordBotInternal(useBasicIntentsOnly));
  botStartChain = run.catch(() => undefined);
  return run;
}

async function startDiscordBotInternal(useBasicIntentsOnly: boolean): Promise<void> {
  const token = getTokenFromEnv();
  if (!token) {
    await destroyDiscordClient();
    botState = 'missing_token';
    botError = 'Variabel lingkungan DISCORD_BOT_TOKEN (atau DISCORD_TOKEN) belum dikonfigurasi di Secrets.';
    botReadyAt = null;
    return;
  }

  await destroyDiscordClient();
  botState = 'connecting';
  botError = null;
  privilegedIntentsFallback = useBasicIntentsOnly;

  const intents = useBasicIntentsOnly
    ? [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildInvites]
    : [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildInvites,
      ];

  const nextClient = new Client({ intents });
  client = nextClient;

  nextClient.once(Events.ClientReady, async (readyClient) => {
    if (client !== nextClient) return;
    botState = 'online';
    botError = null;
    botReadyAt = Date.now();
    reconnectAttempt = 0;
    applyBotPresence();
    pushLog(
      'system',
      `Vienna Bot terhubung sebagai ${readyClient.user.tag}`,
      `Aktif di ${readyClient.guilds.cache.size} server`
    );

    try {
      await registerSlashCommands(token, readyClient.user.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal sinkronisasi slash command';
      pushLog('error', 'Sinkronisasi slash command tertunda', msg);
    }

    await syncGuildInviteCache(readyClient);
    await refreshSavedPanelsOnStartup(readyClient, runtimeCtx);
  });

  nextClient.on(Events.ShardDisconnect, () => {
    if (client !== nextClient) return;
    botState = 'disconnected';
    pushLog('system', 'Koneksi gateway terputus', 'Menjadwalkan reconnect otomatis...');
    scheduleReconnect();
  });

  nextClient.on(Events.ShardReconnecting, () => {
    if (client !== nextClient) return;
    botState = 'connecting';
  });

  nextClient.on(Events.ShardResume, () => {
    if (client !== nextClient) return;
    botState = 'online';
    botError = null;
    applyBotPresence();
  });

  nextClient.on(Events.Error, (err) => {
    if (client !== nextClient) return;
    pushLog('error', 'Gateway error', err.message);
  });

  nextClient.on(Events.InviteCreate, () => {
    if (client !== nextClient) return;
    void syncGuildInviteCache(nextClient);
  });

  nextClient.on(Events.InviteDelete, () => {
    if (client !== nextClient) return;
    void syncGuildInviteCache(nextClient);
  });

  nextClient.on(Events.GuildMemberAdd, (member) => {
    if (client !== nextClient) return;
    void handleGuildMemberAdd(nextClient, member, runtimeCtx);
  });

  nextClient.on(Events.GuildMemberRemove, (member) => {
    if (client !== nextClient) return;
    if (!member.partial) {
      void handleGuildMemberRemove(member, runtimeCtx);
    }
  });

  nextClient.on(Events.InteractionCreate, (interaction) => {
    if (client !== nextClient) return;
    void handleInteractionCreate(nextClient, interaction, runtimeCtx);
  });

  nextClient.on(Events.MessageCreate, (message) => {
    if (client !== nextClient) return;
    void handleMessageCreate(nextClient, message, runtimeCtx);
  });

  try {
    await nextClient.login(token);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const lower = message.toLowerCase();

    if (lower.includes('disallowed intents') && !useBasicIntentsOnly) {
      pushLog(
        'system',
        'Privileged intents belum aktif di Portal Discord',
        'Beralih otomatis ke mode dasar agar bot tetap online.'
      );
      await startDiscordBotInternal(true);
      return;
    }

    if (lower.includes('invalid token') || lower.includes('an invalid token was provided')) {
      botState = 'auth_error';
      botError =
        'Token Discord ditolak oleh gateway. Reset token di Discord Developer Portal lalu perbarui DISCORD_BOT_TOKEN di Secrets.';
      pushLog('error', 'Autentikasi token gagal', 'Token ditolak oleh Discord Gateway');
      return;
    }

    botState = 'disconnected';
    botError = message;
    pushLog('error', 'Gagal terhubung ke Discord', message);
    scheduleReconnect();
  }
}

function getGuildSummaries(): GuildSummary[] {
  if (!client?.isReady()) return [];
  return client.guilds.cache.map((guild) => ({
    id: guild.id,
    name: guild.name,
    memberCount: guild.memberCount,
    iconUrl: guild.iconURL({ size: 128 }),
    channels: guild.channels.cache
      .filter(
        (ch) =>
          ch.type === ChannelType.GuildText ||
          ch.type === ChannelType.GuildAnnouncement ||
          ch.type === ChannelType.GuildCategory
      )
      .map((ch) => ({
        id: ch.id,
        name: ch.name,
        type: ch.type === ChannelType.GuildCategory ? ('category' as const) : ('text' as const),
      }))
      .slice(0, 60),
    roles: guild.roles.cache
      .filter((r) => r.id !== guild.roles.everyone.id)
      .map((r) => ({ id: r.id, name: r.name }))
      .slice(0, 60),
  }));
}

function getPrimaryGuildId(): string {
  const connectedFirst = client?.guilds.cache.first()?.id;
  if (connectedFirst) return connectedFirst;
  const envGuild = (process.env.DISCORD_GUILD_ID ?? '').trim();
  if (envGuild) return envGuild;
  const existingKeys = Object.keys(store.guilds);
  return existingKeys[0] ?? DEFAULT_GUILD_ID;
}

function buildStatusSnapshot(): BotStatusSnapshot {
  const tokenConfigured = getTokenFromEnv().length > 0;
  const guilds = getGuildSummaries();
  const memberCount = guilds.reduce((sum, g) => sum + g.memberCount, 0);
  const appUrl = (process.env.APP_URL ?? '').trim();
  const keepAliveUrl = appUrl ? `${appUrl.replace(/\/$/, '')}/health` : '/health';

  return {
    connected: Boolean(client?.isReady() && botState === 'online'),
    state: botState,
    errorMessage: botError,
    botTag: client?.user?.tag ?? null,
    botId: client?.user?.id ?? null,
    avatarUrl: client?.user?.displayAvatarURL({ size: 256 }) ?? null,
    pingMs: client?.isReady() ? Math.max(0, Math.round(client.ws.ping)) : null,
    uptimeMs: botReadyAt ? Date.now() - botReadyAt : Date.now() - SERVER_STARTED_AT,
    startedAt: SERVER_STARTED_AT,
    guildCount: guilds.length,
    memberCount,
    guilds,
    keepAliveUrl,
    tokenConfigured,
    slashCommandsRegistered,
    privilegedIntentsFallback,
    primaryGuildId: getPrimaryGuildId(),
  };
}

const VALID_PRESENCE: PresenceStatus[] = ['online', 'idle', 'dnd'];
const VALID_ACTIVITY: ActivityKind[] = ['Watching', 'Playing', 'Listening', 'Competing'];
const VALID_MATCH_TYPES: MatchType[] = ['contains', 'exact', 'startsWith'];
const VALID_PUNISHMENTS: PunishmentType[] = ['warn', 'timeout', 'kick', 'ban'];

function isValidHex(color: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(color);
}

function isSnowflakeOrEmpty(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (trimmed === '') return '';
  return /^\d{17,22}$/.test(trimmed) ? trimmed : null;
}

const app = express();
app.use(express.json({ limit: '256kb' }));

app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    ok: true,
    botState,
    connected: Boolean(client?.isReady() && botState === 'online'),
    uptimeSeconds: Math.floor((Date.now() - SERVER_STARTED_AT) / 1000),
    wsPingMs: client?.isReady() ? Math.max(0, Math.round(client.ws.ping)) : null,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/bot/status', (_req: Request, res: Response) => {
  const primaryGuildId = getPrimaryGuildId();
  const guildData: GuildViennaData | null = primaryGuildId
    ? ensureGuildData(store, primaryGuildId)
    : null;

  res.json({
    status: buildStatusSnapshot(),
    settings: store.settings,
    commands: store.commands,
    autoResponders: store.autoResponders,
    logs: activityLogs,
    guildData,
  });
});

app.put('/api/bot/settings', (req: Request, res: Response) => {
  const body = req.body as Partial<BotSettings>;
  const prefix = typeof body.prefix === 'string' ? body.prefix.trim() : store.settings.prefix;
  if (!prefix || prefix.length > 5 || /\s/.test(prefix)) {
    res.status(400).json({ error: 'Prefix harus 1–5 karakter tanpa spasi.' });
    return;
  }

  const presenceStatus =
    body.presenceStatus && VALID_PRESENCE.includes(body.presenceStatus)
      ? body.presenceStatus
      : store.settings.presenceStatus;

  const activityType =
    body.activityType && VALID_ACTIVITY.includes(body.activityType)
      ? body.activityType
      : store.settings.activityType;

  const activityText =
    typeof body.activityText === 'string'
      ? body.activityText.trim().slice(0, 80)
      : store.settings.activityText;

  const welcomeEnabled =
    typeof body.welcomeEnabled === 'boolean'
      ? body.welcomeEnabled
      : store.settings.welcomeEnabled;

  const welcomeChannelId =
    body.welcomeChannelId !== undefined
      ? isSnowflakeOrEmpty(body.welcomeChannelId)
      : store.settings.welcomeChannelId;

  if (welcomeChannelId === null) {
    res.status(400).json({ error: 'Format Channel ID welcome tidak valid.' });
    return;
  }

  const welcomeTitle =
    typeof body.welcomeTitle === 'string'
      ? body.welcomeTitle.trim().slice(0, 120)
      : store.settings.welcomeTitle;

  const welcomeMessage =
    typeof body.welcomeMessage === 'string'
      ? body.welcomeMessage.trim().slice(0, 1000)
      : store.settings.welcomeMessage;

  const autoKeepAlivePing =
    typeof body.autoKeepAlivePing === 'boolean'
      ? body.autoKeepAlivePing
      : store.settings.autoKeepAlivePing;

  const storeName =
    typeof body.storeName === 'string' && body.storeName.trim()
      ? body.storeName.trim().slice(0, 80)
      : store.settings.storeName;

  const paymentLogTitleTemplate =
    typeof body.paymentLogTitleTemplate === 'string' && body.paymentLogTitleTemplate.trim()
      ? body.paymentLogTitleTemplate.trim().slice(0, 150)
      : store.settings.paymentLogTitleTemplate;

  const paymentLogBodyTemplate =
    typeof body.paymentLogBodyTemplate === 'string' && body.paymentLogBodyTemplate.trim()
      ? body.paymentLogBodyTemplate.trim().slice(0, 1200)
      : store.settings.paymentLogBodyTemplate;

  const paymentLogFooterTemplate =
    typeof body.paymentLogFooterTemplate === 'string'
      ? body.paymentLogFooterTemplate.trim().slice(0, 150)
      : store.settings.paymentLogFooterTemplate;

  store = {
    ...store,
    settings: {
      prefix,
      presenceStatus,
      activityType,
      activityText,
      welcomeEnabled,
      welcomeChannelId,
      welcomeTitle,
      welcomeMessage,
      autoKeepAlivePing,
      storeName,
      paymentLogTitleTemplate,
      paymentLogBodyTemplate,
      paymentLogFooterTemplate,
    },
  };
  saveStore(store);
  applyBotPresence();
  pushLog('system', 'Konfigurasi bot diperbarui', `Prefix "${prefix}" · Status ${presenceStatus}`);
  res.json({ settings: store.settings, status: buildStatusSnapshot() });
});

app.put('/api/bot/vienna-config', (req: Request, res: Response) => {
  const guildId = getPrimaryGuildId();
  if (!guildId) {
    res.status(400).json({ error: 'Belum ada Guild ID yang terdeteksi.' });
    return;
  }

  const gData = ensureGuildData(store, guildId);
  const body = req.body as Partial<{
    adminRoleId: string;
    modRoleId: string;
    modLogChannelId: string;
    orderChannelId: string;
    welcomeChannelId: string;
    inviterChannelId: string;
    verifyChannelId: string;
    verifyRoleId: string;
    resetRoleId: string;
    ticketPanelChannelId: string;
    purchaseLogChannelId: string;
    welcomeBackgroundUrl: string;
    verifyBannerUrl: string;
    ticketBannerUrl: string;
    qrisImageUrl: string;
    paymentLogImageUrl: string;
  }>;

  const fields: Array<[string, string | undefined, (v: string) => void]> = [
    ['adminRoleId', body.adminRoleId, (v) => { gData.adminRoleId = v; }],
    ['modRoleId', body.modRoleId, (v) => { gData.modRoleId = v; }],
    ['modLogChannelId', body.modLogChannelId, (v) => { gData.modLogChannelId = v; }],
    ['orderChannelId', body.orderChannelId, (v) => { gData.orderChannelId = v; }],
    ['welcomeChannelId', body.welcomeChannelId, (v) => { gData.welcomeChannelId = v; }],
    ['inviterChannelId', body.inviterChannelId, (v) => { gData.inviterChannelId = v; }],
    ['verifyChannelId', body.verifyChannelId, (v) => { gData.verify.channelId = v; }],
    ['verifyRoleId', body.verifyRoleId, (v) => { gData.verify.verifyRoleId = v; }],
    ['resetRoleId', body.resetRoleId, (v) => { gData.verify.resetRoleId = v; }],
    ['ticketPanelChannelId', body.ticketPanelChannelId, (v) => { gData.ticket.panelChannelId = v; }],
    ['purchaseLogChannelId', body.purchaseLogChannelId, (v) => { gData.ticket.purchaseLogChannelId = v; }],
  ];

  for (const [name, rawVal, apply] of fields) {
    if (rawVal === undefined) continue;
    const valid = isSnowflakeOrEmpty(rawVal);
    if (valid === null) {
      res.status(400).json({ error: `Format ID untuk ${name} harus berupa angka Discord ID (17–22 digit) atau kosong.` });
      return;
    }
    apply(valid);
  }

  const urlFields: Array<[string, string | undefined, (v: string) => void]> = [
    ['welcomeBackgroundUrl', body.welcomeBackgroundUrl, (v) => { gData.welcomeBackgroundUrl = v; }],
    ['verifyBannerUrl', body.verifyBannerUrl, (v) => { gData.verifyBannerUrl = v; }],
    ['ticketBannerUrl', body.ticketBannerUrl, (v) => { gData.ticketBannerUrl = v; }],
    ['qrisImageUrl', body.qrisImageUrl, (v) => { gData.qrisImageUrl = v; }],
    ['paymentLogImageUrl', body.paymentLogImageUrl, (v) => { gData.paymentLogImageUrl = v; }],
  ];

  for (const [name, rawUrl, apply] of urlFields) {
    if (rawUrl === undefined) continue;
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (trimmed && !isSafeHttpsUrl(trimmed)) {
      res.status(400).json({ error: `URL ${name} harus berupa tautan HTTPS publik yang valid.` });
      return;
    }
    apply(trimmed);
  }

  saveStore(store);
  pushLog('system', 'Konfigurasi Vienna diperbarui', `Server ${guildId}`);
  res.json({ guildData: gData });
});

app.post('/api/bot/products', async (req: Request, res: Response) => {
  const guildId = getPrimaryGuildId();
  if (!guildId) {
    res.status(400).json({ error: 'Belum ada Guild ID yang terdeteksi.' });
    return;
  }

  const gData = ensureGuildData(store, guildId);
  const body = req.body as Partial<ManualProduct> & { publishNow?: boolean };
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
  if (!name) {
    res.status(400).json({ error: 'Nama produk wajib diisi.' });
    return;
  }

  const priceNum = typeof body.price === 'number' ? body.price : Number(String(body.price ?? '').replace(/[^\d]/g, ''));
  if (!Number.isFinite(priceNum) || priceNum < 0) {
    res.status(400).json({ error: 'Harga produk harus berupa angka >= 0.' });
    return;
  }
  const price = Math.round(priceNum);

  const description = typeof body.description === 'string' ? body.description.trim().slice(0, 1800) : '';
  if (!description) {
    res.status(400).json({ error: 'Deskripsi / daftar fitur produk wajib diisi.' });
    return;
  }

  const rawCode = typeof body.code === 'string' ? body.code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20) : '';
  const code = rawCode || `PRD-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  if (gData.products.some((p) => p.code.toUpperCase() === code)) {
    res.status(400).json({ error: `Kode produk "${code}" sudah digunakan.` });
    return;
  }

  const channelId = isSnowflakeOrEmpty(body.channelId ?? '');
  if (channelId === null) {
    res.status(400).json({ error: 'Channel tujuan produk tidak valid.' });
    return;
  }

  const rawImageUrl = typeof body.imageUrl === 'string' ? body.imageUrl.trim() : '';
  let imageUrl = '';
  if (rawImageUrl) {
    const resolved = await resolveImageOrPinterestUrl(rawImageUrl);
    if (!resolved.ok) {
      res.status(400).json({ error: resolved.error ?? 'URL gambar produk tidak valid (harus HTTPS).' });
      return;
    }
    imageUrl = resolved.imageUrl ?? rawImageUrl;
  }

  const footer =
    typeof body.footer === 'string' && body.footer.trim()
      ? body.footer.trim().slice(0, 120)
      : 'Powered by Vienna • Support Server';

  const now = Date.now();
  const product: ManualProduct = {
    id: `prod-${crypto.randomUUID().slice(0, 8)}`,
    code,
    name,
    price,
    description,
    imageUrl,
    channelId,
    footer,
    messageId: null,
    createdAt: now,
    updatedAt: now,
  };

  gData.products.unshift(product);
  saveStore(store);
  pushLog('system', `Produk manual ditambahkan: ${name} [${code}]`, `Rp ${price.toLocaleString('id-ID')}`);

  let published = false;
  let publishError: string | null = null;
  if (body.publishNow) {
    if (!channelId) {
      publishError = 'Pilih channel tujuan terlebih dahulu untuk mengirim kartu produk.';
    } else if (!client?.isReady()) {
      publishError = 'Produk tersimpan, tetapi bot belum online untuk mengirim ke Discord.';
    } else {
      const guild = client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null));
      if (!guild) {
        publishError = 'Server Discord tidak ditemukan.';
      } else {
        try {
          await publishManualProductCard({
            client,
            guild,
            store,
            gData,
            product,
            channelId,
            ctx: runtimeCtx,
          });
          published = true;
        } catch (err) {
          publishError = err instanceof Error ? err.message : 'Gagal mengirim kartu produk ke channel.';
        }
      }
    }
  }

  res.status(201).json({
    product,
    products: gData.products,
    published,
    publishError,
  });
});

app.put('/api/bot/products/:id', async (req: Request, res: Response) => {
  const guildId = getPrimaryGuildId();
  if (!guildId) {
    res.status(400).json({ error: 'Belum ada Guild ID yang terdeteksi.' });
    return;
  }

  const gData = ensureGuildData(store, guildId);
  const existing = gData.products.find((p) => p.id === req.params.id);
  if (!existing) {
    res.status(404).json({ error: 'Produk tidak ditemukan.' });
    return;
  }

  const body = req.body as Partial<ManualProduct>;
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 100) : existing.name;
  const priceNum =
    body.price !== undefined
      ? typeof body.price === 'number'
        ? body.price
        : Number(String(body.price).replace(/[^\d]/g, ''))
      : existing.price;
  if (!Number.isFinite(priceNum) || priceNum < 0) {
    res.status(400).json({ error: 'Harga produk harus berupa angka >= 0.' });
    return;
  }
  const description =
    typeof body.description === 'string' && body.description.trim()
      ? body.description.trim().slice(0, 1800)
      : existing.description;

  const rawCode =
    typeof body.code === 'string'
      ? body.code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20)
      : existing.code;
  const code = rawCode || existing.code;
  if (gData.products.some((p) => p.id !== existing.id && p.code.toUpperCase() === code)) {
    res.status(400).json({ error: `Kode produk "${code}" sudah digunakan produk lain.` });
    return;
  }

  const channelId =
    body.channelId !== undefined ? isSnowflakeOrEmpty(body.channelId) : existing.channelId;
  if (channelId === null) {
    res.status(400).json({ error: 'Channel tujuan produk tidak valid.' });
    return;
  }

  let imageUrl = existing.imageUrl;
  if (typeof body.imageUrl === 'string') {
    const raw = body.imageUrl.trim();
    if (!raw) {
      imageUrl = '';
    } else {
      const resolved = await resolveImageOrPinterestUrl(raw);
      if (!resolved.ok) {
        res.status(400).json({ error: resolved.error ?? 'URL gambar tidak valid.' });
        return;
      }
      imageUrl = resolved.imageUrl ?? raw;
    }
  }

  existing.name = name;
  existing.code = code;
  existing.price = Math.round(priceNum);
  existing.description = description;
  existing.channelId = channelId;
  existing.imageUrl = imageUrl;
  existing.footer =
    typeof body.footer === 'string' && body.footer.trim()
      ? body.footer.trim().slice(0, 120)
      : existing.footer;
  existing.updatedAt = Date.now();
  saveStore(store);

  res.json({ product: existing, products: gData.products });
});

app.post('/api/bot/products/:id/publish', async (req: Request, res: Response) => {
  const guildId = getPrimaryGuildId();
  if (!guildId) {
    res.status(400).json({ error: 'Belum ada Guild ID yang terdeteksi.' });
    return;
  }
  if (!client?.isReady()) {
    res.status(400).json({ error: 'Bot belum terhubung ke Discord Gateway.' });
    return;
  }

  const gData = ensureGuildData(store, guildId);
  const product = gData.products.find((p) => p.id === req.params.id);
  if (!product) {
    res.status(404).json({ error: 'Produk tidak ditemukan.' });
    return;
  }

  const bodyChannel = typeof req.body?.channelId === 'string' ? req.body.channelId.trim() : '';
  const targetChannelId = bodyChannel || product.channelId;
  if (!/^\d{17,22}$/.test(targetChannelId)) {
    res.status(400).json({ error: 'Pilih channel Discord tujuan yang valid sebelum mengirim produk.' });
    return;
  }

  const guild = client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null));
  if (!guild) {
    res.status(404).json({ error: 'Server Discord tidak ditemukan.' });
    return;
  }

  try {
    const result = await publishManualProductCard({
      client,
      guild,
      store,
      gData,
      product,
      channelId: targetChannelId,
      ctx: runtimeCtx,
    });
    res.json({ ok: true, ...result, product, products: gData.products });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Gagal mengirim produk ke channel Discord.';
    res.status(400).json({ error: msg });
  }
});

app.delete('/api/bot/products/:id', (req: Request, res: Response) => {
  const guildId = getPrimaryGuildId();
  if (!guildId) {
    res.status(400).json({ error: 'Belum ada Guild ID yang terdeteksi.' });
    return;
  }
  const gData = ensureGuildData(store, guildId);
  const idx = gData.products.findIndex((p) => p.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: 'Produk tidak ditemukan.' });
    return;
  }
  const [removed] = gData.products.splice(idx, 1);
  saveStore(store);
  pushLog('system', `Produk "${removed.name}" [${removed.code}] dihapus`, 'Dihapus dari katalog');
  res.json({ products: gData.products });
});

app.put('/api/bot/automod', (req: Request, res: Response) => {
  const guildId = getPrimaryGuildId();
  if (!guildId) {
    res.status(400).json({ error: 'Belum ada Guild ID yang terdeteksi.' });
    return;
  }

  const gData = ensureGuildData(store, guildId);
  const body = req.body as Partial<AutoModConfig>;

  if (typeof body.antiSpam === 'boolean') gData.autoMod.antiSpam = body.antiSpam;
  if (typeof body.antiLink === 'boolean') gData.autoMod.antiLink = body.antiLink;
  if (typeof body.mentionSpam === 'boolean') gData.autoMod.mentionSpam = body.mentionSpam;
  if (typeof body.inviteFilter === 'boolean') gData.autoMod.inviteFilter = body.inviteFilter;

  if (body.punishments && typeof body.punishments === 'object') {
    const keys: AutoModRuleKey[] = ['antiSpam', 'antiLink', 'mentionSpam', 'inviteFilter'];
    for (const key of keys) {
      const val = body.punishments[key];
      if (val && VALID_PUNISHMENTS.includes(val)) {
        gData.autoMod.punishments[key] = val;
      }
    }
  }

  saveStore(store);
  pushLog('mod', 'Pengaturan AutoMod diperbarui', `Server ${guildId}`);
  res.json({ autoMod: gData.autoMod });
});

app.post('/api/bot/commands', (req: Request, res: Response) => {
  const body = req.body as Partial<CustomCommand>;
  const trigger = typeof body.trigger === 'string' ? body.trigger.trim().toLowerCase() : '';
  if (!/^[a-z0-9_-]{1,32}$/.test(trigger)) {
    res.status(400).json({ error: 'Nama command hanya boleh huruf kecil, angka, "-" atau "_" (1–32 karakter).' });
    return;
  }
  if (trigger === 'ping' || trigger === 'help' || trigger === 'hapus') {
    res.status(400).json({ error: 'Nama command tersebut sudah dipakai oleh perintah bawaan.' });
    return;
  }
  if (store.commands.some((c) => c.trigger === trigger)) {
    res.status(400).json({ error: `Command "${trigger}" sudah ada.` });
    return;
  }

  const responseText = typeof body.response === 'string' ? body.response.trim() : '';
  if (!responseText || responseText.length > 1800) {
    res.status(400).json({ error: 'Balasan command wajib diisi (maks 1800 karakter).' });
    return;
  }

  const description =
    typeof body.description === 'string' && body.description.trim()
      ? body.description.trim().slice(0, 120)
      : 'Custom command server';

  const embedColor =
    typeof body.embedColor === 'string' && isValidHex(body.embedColor)
      ? body.embedColor
      : '#4F46E5';

  const newCmd: CustomCommand = {
    id: `cmd-${crypto.randomUUID().slice(0, 8)}`,
    trigger,
    description,
    response: responseText,
    isEmbed: Boolean(body.isEmbed),
    embedColor,
    enabled: body.enabled !== false,
    usageCount: 0,
  };

  store = { ...store, commands: [newCmd, ...store.commands] };
  saveStore(store);
  pushLog('system', `Command ${store.settings.prefix}${trigger} ditambahkan`, description);
  res.status(201).json({ command: newCmd, commands: store.commands });
});

app.patch('/api/bot/commands/:id', (req: Request, res: Response) => {
  const id = req.params.id;
  const idx = store.commands.findIndex((c) => c.id === id);
  if (idx === -1) {
    res.status(404).json({ error: 'Command tidak ditemukan.' });
    return;
  }

  const existing = store.commands[idx];
  const body = req.body as Partial<CustomCommand>;
  const updated: CustomCommand = {
    ...existing,
    description:
      typeof body.description === 'string' && body.description.trim()
        ? body.description.trim().slice(0, 120)
        : existing.description,
    response:
      typeof body.response === 'string' && body.response.trim()
        ? body.response.trim().slice(0, 1800)
        : existing.response,
    isEmbed: typeof body.isEmbed === 'boolean' ? body.isEmbed : existing.isEmbed,
    embedColor:
      typeof body.embedColor === 'string' && isValidHex(body.embedColor)
        ? body.embedColor
        : existing.embedColor,
    enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
  };

  const nextCommands = [...store.commands];
  nextCommands[idx] = updated;
  store = { ...store, commands: nextCommands };
  saveStore(store);
  res.json({ command: updated, commands: store.commands });
});

app.delete('/api/bot/commands/:id', (req: Request, res: Response) => {
  const id = req.params.id;
  const target = store.commands.find((c) => c.id === id);
  if (!target) {
    res.status(404).json({ error: 'Command tidak ditemukan.' });
    return;
  }
  store = { ...store, commands: store.commands.filter((c) => c.id !== id) };
  saveStore(store);
  pushLog('system', `Command ${store.settings.prefix}${target.trigger} dihapus`, 'Dihapus dari daftar aktif');
  res.json({ commands: store.commands });
});

app.post('/api/bot/responders', (req: Request, res: Response) => {
  const body = req.body as Partial<AutoResponderRule>;
  const keyword = typeof body.keyword === 'string' ? body.keyword.trim() : '';
  if (!keyword || keyword.length > 80) {
    res.status(400).json({ error: 'Kata kunci wajib diisi (maks 80 karakter).' });
    return;
  }
  if (store.autoResponders.some((r) => r.keyword.trim().toLowerCase() === keyword.toLowerCase())) {
    res.status(400).json({ error: `Kata kunci auto-reply "${keyword}" sudah ada.` });
    return;
  }

  const reply = typeof body.reply === 'string' ? body.reply.trim() : '';
  if (!reply || reply.length > 1500) {
    res.status(400).json({ error: 'Balasan otomatis wajib diisi (maks 1500 karakter).' });
    return;
  }

  const matchType =
    body.matchType && VALID_MATCH_TYPES.includes(body.matchType)
      ? body.matchType
      : 'contains';

  const rule: AutoResponderRule = {
    id: `ar-${crypto.randomUUID().slice(0, 8)}`,
    keyword,
    matchType,
    reply,
    enabled: body.enabled !== false,
    hitCount: 0,
  };

  store = { ...store, autoResponders: [rule, ...store.autoResponders] };
  saveStore(store);
  pushLog('system', `Auto-reply "${keyword}" ditambahkan`, `Mode ${matchType}`);
  res.status(201).json({ rule, autoResponders: store.autoResponders });
});

app.patch('/api/bot/responders/:id', (req: Request, res: Response) => {
  const id = req.params.id;
  const idx = store.autoResponders.findIndex((r) => r.id === id);
  if (idx === -1) {
    res.status(404).json({ error: 'Aturan auto-reply tidak ditemukan.' });
    return;
  }
  const existing = store.autoResponders[idx];
  const body = req.body as Partial<AutoResponderRule>;
  const updated: AutoResponderRule = {
    ...existing,
    enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
    reply:
      typeof body.reply === 'string' && body.reply.trim()
        ? body.reply.trim().slice(0, 1500)
        : existing.reply,
    matchType:
      body.matchType && VALID_MATCH_TYPES.includes(body.matchType)
        ? body.matchType
        : existing.matchType,
  };

  const next = [...store.autoResponders];
  next[idx] = updated;
  store = { ...store, autoResponders: next };
  saveStore(store);
  res.json({ rule: updated, autoResponders: store.autoResponders });
});

app.delete('/api/bot/responders/:id', (req: Request, res: Response) => {
  const id = req.params.id;
  const target = store.autoResponders.find((r) => r.id === id);
  if (!target) {
    res.status(404).json({ error: 'Aturan auto-reply tidak ditemukan.' });
    return;
  }
  store = {
    ...store,
    autoResponders: store.autoResponders.filter((r) => r.id !== id),
  };
  saveStore(store);
  pushLog('system', `Auto-reply "${target.keyword}" dihapus`, 'Dihapus dari aturan');
  res.json({ autoResponders: store.autoResponders });
});

app.post('/api/bot/announce', async (req: Request, res: Response) => {
  if (!client?.isReady()) {
    res.status(400).json({ error: 'Bot belum terhubung ke Discord Gateway.' });
    return;
  }

  const body = req.body as {
    channelId?: unknown;
    title?: unknown;
    message?: unknown;
    asEmbed?: unknown;
    embedColor?: unknown;
  };

  const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
  if (!/^\d{17,22}$/.test(channelId)) {
    res.status(400).json({ error: 'Pilih channel tujuan yang valid.' });
    return;
  }

  const messageText = typeof body.message === 'string' ? body.message.trim() : '';
  if (!messageText || messageText.length > 1800) {
    res.status(400).json({ error: 'Isi pesan pengumuman wajib diisi (maks 1800 karakter).' });
    return;
  }

  const channel = client.channels.cache.get(channelId);
  if (!channel || !channel.isTextBased() || channel.isDMBased()) {
    res.status(404).json({ error: 'Channel tidak ditemukan di server yang terhubung.' });
    return;
  }

  try {
    if (body.asEmbed) {
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
      const color =
        typeof body.embedColor === 'string' && isValidHex(body.embedColor)
          ? parseHexColor(body.embedColor)
          : 0x4f46e5;
      const embed = new EmbedBuilder().setColor(color).setDescription(messageText).setTimestamp();
      if (title) embed.setTitle(title);
      await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    } else {
      await channel.send({ content: messageText, allowedMentions: { parse: [] } });
    }
    pushLog('system', `Pengumuman dikirim ke #${'name' in channel ? channel.name : channelId}`, messageText.slice(0, 80));
    res.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Gagal mengirim pengumuman ke channel.';
    pushLog('error', 'Pengumuman gagal dikirim', msg);
    res.status(500).json({ error: msg });
  }
});

app.post('/api/bot/reconnect', async (_req: Request, res: Response) => {
  pushLog('system', 'Reconnect manual diminta dari dashboard', 'Memulai ulang sesi Discord Gateway');
  await startDiscordBot(false);
  res.json({ status: buildStatusSnapshot() });
});

app.post('/api/bot/test-command', (req: Request, res: Response) => {
  const body = req.body as { input?: unknown };
  const input = typeof body.input === 'string' ? body.input.trim() : '';
  if (!input || input.length > 300) {
    res.status(400).json({ error: 'Masukkan simulasi pesan (1–300 karakter).' });
    return;
  }

  const prefix = store.settings.prefix;
  if (input.startsWith(prefix)) {
    const withoutPrefix = input.slice(prefix.length).trim();
    const [rawTrigger] = withoutPrefix.split(/\s+/);
    const trigger = (rawTrigger ?? '').toLowerCase();

    if (trigger === 'ping') {
      res.json({
        matched: true,
        source: 'builtin',
        reply: `Pong! Bot dalam kondisi siap (${botState}).`,
        isEmbed: false,
      });
      return;
    }

    if (trigger === 'help') {
      const active = store.commands
        .filter((c) => c.enabled)
        .map((c) => `${prefix}${c.trigger}`)
        .join(', ');
      res.json({
        matched: true,
        source: 'builtin',
        reply: `Vienna Slash Commands aktif · Custom: ${active || 'tidak ada'}`,
        isEmbed: false,
      });
      return;
    }

    const found = store.commands.find(
      (c) => c.enabled && c.trigger.toLowerCase() === trigger
    );
    if (found) {
      res.json({
        matched: true,
        source: 'custom_command',
        reply: found.response,
        isEmbed: found.isEmbed,
        embedColor: found.embedColor,
      });
      return;
    }
  }

  const lowered = input.toLowerCase();
  const matchedRule = store.autoResponders.find((r) => {
    if (!r.enabled) return false;
    const kw = r.keyword.trim().toLowerCase();
    return (
      (r.matchType === 'exact' && lowered === kw) ||
      (r.matchType === 'startsWith' && lowered.startsWith(kw)) ||
      (r.matchType === 'contains' && lowered.includes(kw))
    );
  });

  if (matchedRule) {
    res.json({
      matched: true,
      source: 'auto_responder',
      reply: matchedRule.reply,
      isEmbed: false,
    });
    return;
  }

  res.json({
    matched: false,
    source: null,
    reply: 'Tidak ada command atau auto-reply yang cocok untuk pesan ini.',
    isEmbed: false,
  });
});

app.get('/api/bot/export-config', (_req: Request, res: Response) => {
  const bundle = buildExportBundle(store, getPrimaryGuildId());
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="vienna-update.json"');
  res.send(JSON.stringify(bundle, null, 2));
});

app.post('/api/bot/import-update', async (req: Request, res: Response) => {
  const body = req.body as { fileName?: unknown; content?: unknown };
  const fileName = typeof body.fileName === 'string' ? body.fileName.trim().slice(0, 120) : '';
  const content = typeof body.content === 'string' ? body.content : '';

  if (!fileName) {
    res.status(400).json({ error: 'Nama file wajib disertakan.' });
    return;
  }
  if (!content.trim() || content.length > 200_000) {
    res.status(400).json({ error: 'Isi file kosong atau melebihi batas 200 KB.' });
    return;
  }

  try {
    const summary = applyDeclarativeUpdate(fileName, content, store, getPrimaryGuildId());
    applyBotPresence();
    if (client?.isReady()) {
      await refreshSavedPanelsOnStartup(client, runtimeCtx);
    }
    pushLog(
      'system',
      `Update file ${fileName} diterapkan (${summary.format})`,
      `${summary.updatedSettingsCount} setting, ${summary.updatedGuildFieldsCount} field server, ${summary.upsertedCommandsCount} command, ${summary.upsertedRespondersCount} auto-reply`
    );
    res.json({ summary });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Gagal memproses file update.';
    res.status(400).json({ error: msg });
  }
});

let selfPingTimer: ReturnType<typeof setInterval> | null = null;

function startSelfKeepAliveLoop(): void {
  if (selfPingTimer) clearInterval(selfPingTimer);
  selfPingTimer = setInterval(async () => {
    if (!store.settings.autoKeepAlivePing) return;
    const rawUrl = (process.env.APP_URL ?? '').trim();
    if (!rawUrl) return;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      const healthUrl = `${parsed.origin}/health`;
      await fetch(healthUrl, { method: 'GET', signal: AbortSignal.timeout(5000) });
    } catch {
      // Ignore transient self-ping network errors
    }
  }, 4 * 60 * 1000);
}

async function bootstrap(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    pushLog('system', `Keep-alive server aktif di port ${PORT}`, 'Siap menerima health check 24/7');
    startSelfKeepAliveLoop();
    void startDiscordBot(false);
  });

  const shutdown = async () => {
    if (selfPingTimer) clearInterval(selfPingTimer);
    await destroyDiscordClient();
    httpServer.close(() => process.exit(0));
  };

  process.on('SIGTERM', () => {
    void shutdown();
  });
  process.on('SIGINT', () => {
    void shutdown();
  });
}

void bootstrap();
