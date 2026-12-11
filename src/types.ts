export type BotConnectionState =
  | 'online'
  | 'connecting'
  | 'disconnected'
  | 'missing_token'
  | 'auth_error';

export type PresenceStatus = 'online' | 'idle' | 'dnd';

export type ActivityKind = 'Watching' | 'Playing' | 'Listening' | 'Competing';

export type MatchType = 'contains' | 'exact' | 'startsWith';

export type LogCategory =
  | 'command'
  | 'slash'
  | 'auto_reply'
  | 'welcome'
  | 'ticket'
  | 'payment'
  | 'verify'
  | 'mod'
  | 'system'
  | 'error';

export type TicketType = 'purchase' | 'report' | 'question';

export type PunishmentType = 'warn' | 'timeout' | 'kick' | 'ban';

export type AutoModRuleKey = 'antiSpam' | 'antiLink' | 'mentionSpam' | 'inviteFilter';

export interface GuildChannelSummary {
  id: string;
  name: string;
  type: 'text' | 'category';
}

export interface GuildRoleSummary {
  id: string;
  name: string;
}

export interface GuildSummary {
  id: string;
  name: string;
  memberCount: number;
  iconUrl: string | null;
  channels: GuildChannelSummary[];
  roles: GuildRoleSummary[];
}

export interface CustomCommand {
  id: string;
  trigger: string;
  description: string;
  response: string;
  isEmbed: boolean;
  embedColor: string;
  enabled: boolean;
  usageCount: number;
}

export interface AutoResponderRule {
  id: string;
  keyword: string;
  matchType: MatchType;
  reply: string;
  enabled: boolean;
  hitCount: number;
}

export interface BotSettings {
  prefix: string;
  presenceStatus: PresenceStatus;
  activityType: ActivityKind;
  activityText: string;
  welcomeEnabled: boolean;
  welcomeChannelId: string;
  welcomeTitle: string;
  welcomeMessage: string;
  autoKeepAlivePing: boolean;
  storeName: string;
  paymentLogTitleTemplate: string;
  paymentLogBodyTemplate: string;
  paymentLogFooterTemplate: string;
}

export interface VerifyConfig {
  channelId: string;
  panelMessageId: string;
  verifyRoleId: string;
  resetRoleId: string;
}

export interface VerifyRecord {
  userId: string;
  chosenName: string;
  verifiedAt: number;
  lastNameChangeAt: number;
  leftAt: number | null;
}

export interface TicketConfig {
  panelChannelId: string;
  panelMessageId: string;
  panelTitle: string;
  panelDescription: string;
  panelFooter?: string;
  purchaseCategoryId: string;
  reportCategoryId: string;
  questionCategoryId: string;
  memberRoleId: string;
  purchaseLogChannelId: string;
}

export interface ActiveTicket {
  code: string;
  channelId: string;
  userId: string;
  username: string;
  type: TicketType;
  createdAt: number;
}

export interface QrisInvoice {
  id: string;
  ticketCode: string;
  channelId: string;
  invoiceMessageId: string;
  reviewMessageId: string | null;
  buyerId: string | null;
  submittedById: string | null;
  product: string;
  amount: number;
  proofUrl: string | null;
  status: 'unpaid' | 'pending' | 'paid' | 'denied';
  createdAt: number;
  updatedAt: number;
}

export interface ManualProduct {
  id: string;
  code: string;
  name: string;
  price: number;
  description: string;
  imageUrl: string;
  channelId: string;
  footer: string;
  messageId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AutoModConfig {
  antiSpam: boolean;
  antiLink: boolean;
  mentionSpam: boolean;
  inviteFilter: boolean;
  punishments: Record<AutoModRuleKey, PunishmentType>;
}

export interface ModCase {
  caseNumber: number;
  action: 'warn' | 'timeout' | 'untimeout' | 'kick' | 'ban' | 'unban' | 'automod';
  targetId: string;
  targetTag: string;
  moderatorId: string;
  moderatorTag: string;
  reason: string;
  timestamp: number;
}

export interface GuildViennaData {
  guildId: string;
  applicationId: string;
  adminRoleId: string;
  modRoleId: string;
  modLogChannelId: string;
  orderChannelId: string;
  welcomeChannelId: string;
  welcomeTitle: string;
  welcomeDescription: string;
  welcomeBackgroundUrl: string;
  inviterChannelId: string;
  inviterTemplate: string;
  inviteCounts: Record<string, number>;
  verify: VerifyConfig;
  verifyBannerUrl: string;
  verifyRecords: Record<string, VerifyRecord>;
  ticket: TicketConfig;
  ticketBannerUrl: string;
  qrisImageUrl: string;
  paymentLogImageUrl: string;
  activeTickets: ActiveTicket[];
  usedTicketCodes: string[];
  invoices: QrisInvoice[];
  products: ManualProduct[];
  warnings: Record<string, Array<{ id: string; moderatorId: string; reason: string; timestamp: number }>>;
  modCases: ModCase[];
  autoMod: AutoModConfig;
}

export interface ActivityLogEntry {
  id: string;
  timestamp: number;
  type: LogCategory;
  summary: string;
  detail: string;
}

export interface BotStatusSnapshot {
  connected: boolean;
  state: BotConnectionState;
  errorMessage: string | null;
  botTag: string | null;
  botId: string | null;
  avatarUrl: string | null;
  pingMs: number | null;
  uptimeMs: number;
  startedAt: number;
  guildCount: number;
  memberCount: number;
  guilds: GuildSummary[];
  keepAliveUrl: string;
  tokenConfigured: boolean;
  slashCommandsRegistered: number;
  privilegedIntentsFallback: boolean;
  primaryGuildId: string;
}

export interface DashboardPayload {
  status: BotStatusSnapshot;
  settings: BotSettings;
  commands: CustomCommand[];
  autoResponders: AutoResponderRule[];
  logs: ActivityLogEntry[];
  guildData: GuildViennaData | null;
}
