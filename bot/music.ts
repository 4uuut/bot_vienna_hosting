import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionDisconnectReason,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import type {
  AudioPlayer,
  AudioResource,
  DiscordGatewayAdapterCreator,
  VoiceConnection,
} from '@discordjs/voice';
import { Ytdl, Quality, parseVideoId } from '@distube/ytdl-core';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import type { Guild, TextBasedChannel, VoiceBasedChannel } from 'discord.js';
import sodium from 'libsodium-wrappers';
import { YouTube } from 'youtube-sr';
import { isSafeHttpsUrl } from './utils.ts';
import type {
  MusicGuildSnapshot,
  MusicLoopMode,
  MusicSourceKind,
  MusicTrackSummary,
} from '../src/types.ts';

export type MusicLogFn = (summary: string, detail: string) => void;

export interface InternalTrack extends MusicTrackSummary {
  /** Search query used when falling back to SoundCloud / Audius / YouTube. */
  audioLookupQuery?: string;
}

interface GuildMusicSession {
  guildId: string;
  voiceChannelId: string;
  voiceChannelName: string;
  textChannelId: string | null;
  textChannel: TextBasedChannel | null;
  connection: VoiceConnection;
  player: AudioPlayer;
  currentResource: AudioResource | null;
  currentProcess: ChildProcessWithoutNullStreams | null;
  currentSourceStream: NodeJS.ReadableStream | null;
  nowPlaying: InternalTrack | null;
  lastPlayedTrack: InternalTrack | null;
  history: string[];
  queue: InternalTrack[];
  volume: number;
  loopMode: MusicLoopMode;
  autoplay: boolean;
  suppressAutoplayOnce: boolean;
  autoplayInFlight: boolean;
  state: 'idle' | 'playing' | 'paused' | 'buffering';
  lastError: string | null;
  consecutiveErrors: number;
  playbackGeneration: number;
  isAdvancing: boolean;
  idleTimer: NodeJS.Timeout | null;
  destroyed: boolean;
  onLog?: MusicLogFn;
  guild?: Guild;
}

const MAX_QUEUE_LENGTH = 100;
const MAX_PLAYLIST_IMPORT = 25;
const MAX_HISTORY_LENGTH = 50;
const IDLE_DISCONNECT_MS = 5 * 60 * 1000;
const SOUNDCLOUD_CLIENT_TTL_MS = 6 * 60 * 60 * 1000;
const FFMPEG_PROTOCOL_WHITELIST = 'https,tls,tcp,crypto,http,httpproxy';
const AUTOPLAY_FALLBACK_QUERIES = [
  'lagu pop indonesia terbaru',
  'lagu indonesia hits santai',
  'dangdut koplo viral terbaru',
  'acoustic indonesia popular',
  'music chill trending indonesia',
];

const sessions = new Map<string, GuildMusicSession>();
let sharedYtdl: Ytdl | null = null;
let sodiumReadyStarted = false;
let cachedScClientId: { id: string; fetchedAt: number } | null = null;
let youtubeAudioBlockedUntil = 0;
const YOUTUBE_AUDIO_COOLDOWN_MS = 15 * 60 * 1000;
const YOUTUBE_INFO_TIMEOUT_MS = 10_000;
// Hold ~12 minutes of 128 kbps Ogg/Opus in memory so FFmpeg downloads the full track without stalling on 60s proxy keep-alive timeouts.
const AUDIO_PASSTHROUGH_HIGH_WATER_MARK = 12 * 1024 * 1024;

function ensureSodiumReady(): void {
  if (sodiumReadyStarted) return;
  sodiumReadyStarted = true;
  void sodium.ready.catch(() => {
    // @discordjs/voice falls back to Node built-in crypto AES-256-GCM
  });
}

function getYtdl(): Ytdl {
  if (!sharedYtdl) {
    sharedYtdl = new Ytdl();
  }
  return sharedYtdl;
}

export function formatSeconds(sec: number | null | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) {
    return 'LIVE / —';
  }
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);

const SPOTIFY_HOSTS = new Set([
  'open.spotify.com',
  'play.spotify.com',
  'spotify.link',
]);

const SOUNDCLOUD_HOSTS = new Set([
  'soundcloud.com',
  'www.soundcloud.com',
  'm.soundcloud.com',
  'on.soundcloud.com',
]);

const OTHER_MUSIC_HOSTS = new Set([
  'music.apple.com',
  'deezer.com',
  'www.deezer.com',
  'link.deezer.com',
  'tidal.com',
  'listen.tidal.com',
]);

const DIRECT_AUDIO_EXT_RX = /\.(mp3|wav|ogg|opus|m4a|aac|flac|webm)(\?.*)?$/i;

export type DetectedQueryKind =
  | { kind: 'youtube_video'; url: string }
  | { kind: 'youtube_playlist'; url: string; seedVideoId?: string; isRadio?: boolean }
  | { kind: 'spotify'; url: string; spotifyType: 'track' | 'playlist' | 'album' | 'short'; id: string | null }
  | { kind: 'soundcloud'; url: string }
  | { kind: 'direct_audio'; url: string }
  | { kind: 'other_music_url'; url: string }
  | { kind: 'search'; query: string }
  | { kind: 'invalid_url'; error: string };

export function detectMusicQueryKind(rawInput: string): DetectedQueryKind {
  const trimmed = rawInput.trim().slice(0, 500);
  if (!trimmed) {
    return { kind: 'invalid_url', error: 'Masukkan link lagu (YouTube/Spotify/dll) atau judul lagu.' };
  }

  const looksLikeUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  if (!looksLikeUrl) {
    return { kind: 'search', query: trimmed };
  }

  const parsed = isSafeHttpsUrl(trimmed);
  if (!parsed) {
    return {
      kind: 'invalid_url',
      error: 'URL harus menggunakan HTTPS publik yang valid (bukan localhost/jaringan lokal).',
    };
  }

  const host = parsed.hostname.toLowerCase();

  if (YOUTUBE_HOSTS.has(host)) {
    const listId = parsed.searchParams.get('list');
    const vidId = parseVideoId(parsed.toString()) || undefined;
    const isRadio = Boolean(listId && /^RD/i.test(listId)) || parsed.searchParams.get('start_radio') === '1';
    if (listId || isRadio) {
      return {
        kind: 'youtube_playlist',
        url: parsed.toString(),
        ...(vidId ? { seedVideoId: vidId } : {}),
        ...(isRadio ? { isRadio: true } : {}),
      };
    }
    return { kind: 'youtube_video', url: parsed.toString() };
  }

  if (SPOTIFY_HOSTS.has(host)) {
    if (host === 'spotify.link') {
      return { kind: 'spotify', url: parsed.toString(), spotifyType: 'short', id: null };
    }
    const match = parsed.pathname.match(/\/(?:intl-[a-z-]+\/)?(track|playlist|album)\/([a-zA-Z0-9]+)/i);
    if (!match) {
      return {
        kind: 'invalid_url',
        error: 'Link Spotify harus berupa link track, album, atau playlist yang valid.',
      };
    }
    return {
      kind: 'spotify',
      url: parsed.toString(),
      spotifyType: match[1].toLowerCase() as 'track' | 'playlist' | 'album',
      id: match[2],
    };
  }

  if (SOUNDCLOUD_HOSTS.has(host)) {
    return { kind: 'soundcloud', url: parsed.toString() };
  }

  if (DIRECT_AUDIO_EXT_RX.test(parsed.pathname)) {
    return { kind: 'direct_audio', url: parsed.toString() };
  }

  if (OTHER_MUSIC_HOSTS.has(host)) {
    return { kind: 'other_music_url', url: parsed.toString() };
  }

  return {
    kind: 'invalid_url',
    error:
      'Link belum didukung. Gunakan link YouTube, Spotify, SoundCloud, Apple Music/Deezer, file audio langsung (.mp3/.ogg/.wav/.m4a/.flac), atau ketik judul lagu.',
  };
}

export interface ParsedSpotifyTrackItem {
  title: string;
  artist: string;
  durationSec: number | null;
  thumbnailUrl: string | null;
}

export function parseSpotifyEmbedHtml(
  html: string,
  spotifyType: 'track' | 'playlist' | 'album'
): ParsedSpotifyTrackItem[] {
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([^<]+)<\/script>/);
  if (!match?.[1]) return [];

  try {
    const parsed = JSON.parse(match[1]) as {
      props?: {
        pageProps?: {
          state?: {
            data?: {
              entity?: {
                name?: string;
                title?: string;
                duration?: number;
                artists?: Array<{ name?: string }>;
                coverArt?: { sources?: Array<{ url?: string }> };
                visualIdentity?: { image?: Array<{ url?: string }> };
                trackList?: Array<{ title?: string; subtitle?: string; duration?: number }>;
              };
            };
          };
        };
      };
    };

    const entity = parsed?.props?.pageProps?.state?.data?.entity;
    if (!entity) return [];

    const cover =
      entity.visualIdentity?.image?.[0]?.url ??
      entity.coverArt?.sources?.[0]?.url ??
      null;
    const safeCover = cover && isSafeHttpsUrl(cover) ? cover : null;

    if (spotifyType === 'track') {
      const title = (entity.title || entity.name || '').trim();
      if (!title) return [];
      const artist = (entity.artists ?? [])
        .map((a) => (a.name ?? '').trim())
        .filter(Boolean)
        .join(', ');
      return [
        {
          title,
          artist: artist || 'Spotify',
          durationSec: typeof entity.duration === 'number' ? Math.round(entity.duration / 1000) : null,
          thumbnailUrl: safeCover,
        },
      ];
    }

    const list = entity.trackList ?? [];
    return list
      .slice(0, MAX_PLAYLIST_IMPORT)
      .map((item) => {
        const title = (item.title ?? '').trim();
        const artist = (item.subtitle ?? '').replace(/\u00a0/g, ' ').trim();
        if (!title) return null;
        return {
          title,
          artist: artist || 'Spotify',
          durationSec: typeof item.duration === 'number' ? Math.round(item.duration / 1000) : null,
          thumbnailUrl: safeCover,
        };
      })
      .filter((x): x is ParsedSpotifyTrackItem => x !== null);
  } catch {
    return [];
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function cleanSearchQuery(raw: string): string {
  return raw
    .replace(/\([^)]*(?:official|lyric|lirik|video|music|audio|4k|hd|mv|remaster|visualizer)[^)]*\)/gi, ' ')
    .replace(/\[[^\]]*(?:official|lyric|lirik|video|music|audio|4k|hd|mv|remaster|visualizer)[^\]]*\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface SoundCloudTranscoding {
  url?: string;
  snipped?: boolean;
  preset?: string;
  format?: {
    protocol?: string;
    mime_type?: string;
  };
}

interface SoundCloudTrackObject {
  title?: string;
  permalink_url?: string;
  duration?: number;
  full_duration?: number;
  artwork_url?: string | null;
  policy?: string;
  user?: { username?: string };
  media?: { transcodings?: SoundCloudTranscoding[] };
}

const PREVIEW_TITLE_RX = /\b(preview|snippet|teaser|sample|ringtone|cut|demo|trailer|1\s*menit|30\s*s|60\s*s|30\s*sec|60\s*sec|#?shorts?)\b/i;
const ALT_VERSION_RX = /\b(remix|bootleg|koplo|dangdut|cover|slowed|speed\s*up|sped\s*up|reverb|mashup|edit|karaoke|instrumental|8d|nightcore|dj)\b/i;

export function isShortPreviewTitle(title: string, query: string): boolean {
  if (!title) return false;
  if (PREVIEW_TITLE_RX.test(query)) return false;
  return PREVIEW_TITLE_RX.test(title);
}

export function isFullLengthSoundCloudTrack(track: SoundCloudTrackObject): boolean {
  if (!track.media?.transcodings?.length) return false;
  if (track.policy === 'BLOCK' || track.policy === 'SNIP') return false;
  if (
    typeof track.full_duration === 'number' &&
    track.full_duration > 0 &&
    typeof track.duration === 'number' &&
    track.duration < track.full_duration * 0.85
  ) {
    return false;
  }
  const playable = track.media.transcodings.filter((t) => {
    const mime = (t.format?.mime_type ?? '').toLowerCase();
    return Boolean(t.url) && !t.snipped && !mime.includes('mpegurl');
  });
  return playable.length > 0;
}

export function scoreTrackCandidate(params: {
  title: string;
  durationSec: number | null;
  query: string;
  expectedDurationSec?: number | null;
}): number {
  const { title, durationSec, query, expectedDurationSec } = params;
  const qLower = cleanSearchQuery(query).toLowerCase();
  const tLower = title.toLowerCase();
  let score = 0;

  // Strongly penalize short previews/snippets/teasers/Shorts
  if (isShortPreviewTitle(title, query)) {
    score -= 200;
  }

  // Prefer full-length songs over clips under 90s
  if (durationSec !== null) {
    if (durationSec < 65) score -= 180;
    else if (durationSec < 95) score -= 80;
    else if (durationSec >= 120 && durationSec <= 600) score += 25;
    else if (durationSec > 900) score -= 90; // Avoid 30–60 min DJ compilations / playlists
  }

  // When we already know the expected full song duration (e.g. from YouTube/Spotify), strongly prefer matching length.
  if (expectedDurationSec && expectedDurationSec >= 90 && durationSec !== null) {
    const diff = Math.abs(durationSec - expectedDurationSec);
    if (diff <= 15) score += 90;
    else if (diff <= 30) score += 55;
    else if (diff <= 60) score += 20;
    else if (durationSec < expectedDurationSec * 0.55) score -= 160;
    else if (durationSec > expectedDurationSec * 2.2) score -= 100;
  }

  // Token overlap with cleaned search query
  const qTokens = qLower.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  if (qTokens.length > 0) {
    let matched = 0;
    for (const tok of qTokens) {
      if (tLower.includes(tok)) matched += 1;
    }
    score += Math.round((matched / qTokens.length) * 60);
  }

  // Prefer original track over cover/remix/slowed/speed-up unless user explicitly asked for it
  if (!ALT_VERSION_RX.test(query) && ALT_VERSION_RX.test(title)) {
    score -= 35;
  }

  return score;
}

async function getSoundCloudClientId(forceRefresh = false): Promise<string | null> {
  if (
    !forceRefresh &&
    cachedScClientId &&
    Date.now() - cachedScClientId.fetchedAt < SOUNDCLOUD_CLIENT_TTL_MS
  ) {
    return cachedScClientId.id;
  }

  try {
    const htmlRes = await fetch('https://soundcloud.com', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(7000),
    });
    if (!htmlRes.ok) return null;
    const html = await htmlRes.text();
    const jsUrls = Array.from(
      html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[0-9]+-[a-zA-Z0-9]+\.js/g)
    ).map((m) => m[0]);

    for (const jsUrl of jsUrls.reverse().slice(0, 6)) {
      try {
        const jsRes = await fetch(jsUrl, { signal: AbortSignal.timeout(5000) });
        if (!jsRes.ok) continue;
        const js = await jsRes.text();
        const match = js.match(/client_id[:=]["']([a-zA-Z0-9]{32})["']/);
        if (match?.[1]) {
          cachedScClientId = { id: match[1], fetchedAt: Date.now() };
          return match[1];
        }
      } catch {
        // Try next bundle
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function pickSoundCloudStreamUrl(
  track: SoundCloudTrackObject,
  clientId: string
): Promise<string | null> {
  const transcodings = track.media?.transcodings ?? [];
  if (transcodings.length === 0) return null;

  // Skip stub audio/mpegurl playlists ('mpegurl'.includes('mpeg') is true!) AND snipped Go+ previews.
  // Prefer progressive MP3 first, then HLS MP3, then highest-bitrate HLS AAC/MP4 (aac_160k before aac_96k).
  const validTranscodings = transcodings.filter((t) => {
    const mime = (t.format?.mime_type ?? '').toLowerCase();
    return Boolean(t.url) && !t.snipped && !mime.includes('mpegurl');
  });
  const ordered = [...validTranscodings].sort((a, b) => {
    const score = (t: SoundCloudTranscoding) => {
      const proto = t.format?.protocol ?? '';
      const mime = (t.format?.mime_type ?? '').toLowerCase();
      const preset = (t.preset ?? '').toLowerCase();
      if (proto === 'progressive' && mime === 'audio/mpeg') return 0;
      if (proto === 'progressive') return 1;
      if (proto === 'hls' && mime === 'audio/mpeg') return 2;
      if (proto === 'hls' && mime.includes('mp4') && preset.includes('160')) return 3;
      if (proto === 'hls' && mime.includes('mp4')) return 4;
      return 5;
    };
    return score(a) - score(b);
  });

  for (const tr of ordered) {
    if (!tr.url || !isSafeHttpsUrl(tr.url)) continue;
    try {
      const sep = tr.url.includes('?') ? '&' : '?';
      const infoRes = await fetch(`${tr.url}${sep}client_id=${encodeURIComponent(clientId)}`, {
        signal: AbortSignal.timeout(6000),
      });
      if (!infoRes.ok) continue;
      const data = (await infoRes.json()) as { url?: string };
      if (data.url && isSafeHttpsUrl(data.url)) {
        return data.url;
      }
    } catch {
      // Try next transcoding
    }
  }
  return null;
}

async function resolveSoundCloudStreamByUrl(
  rawUrl: string
): Promise<{ streamUrl: string; track?: SoundCloudTrackObject } | null> {
  let clientId = await getSoundCloudClientId();
  if (!clientId) return null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const apiUrl = `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(rawUrl)}&client_id=${encodeURIComponent(clientId)}`;
      const res = await fetch(apiUrl, { signal: AbortSignal.timeout(7000) });
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        clientId = await getSoundCloudClientId(true);
        if (!clientId) return null;
        continue;
      }
      if (!res.ok) return null;
      const scTrack = (await res.json()) as SoundCloudTrackObject;
      const streamUrl = await pickSoundCloudStreamUrl(scTrack, clientId);
      if (streamUrl) return { streamUrl, track: scTrack };
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

async function searchSoundCloudStream(
  query: string,
  expectedDurationSec?: number | null
): Promise<{ streamUrl: string; track: SoundCloudTrackObject } | null> {
  const cleaned = cleanSearchQuery(query) || query.trim();
  if (!cleaned) return null;

  let clientId = await getSoundCloudClientId();
  if (!clientId) return null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const apiUrl = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(cleaned)}&limit=12&client_id=${encodeURIComponent(clientId)}`;
      const res = await fetch(apiUrl, { signal: AbortSignal.timeout(7000) });
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        clientId = await getSoundCloudClientId(true);
        if (!clientId) return null;
        continue;
      }
      if (!res.ok) return null;
      const data = (await res.json()) as { collection?: SoundCloudTrackObject[] };
      const candidates = (data.collection ?? []).filter(isFullLengthSoundCloudTrack);
      // Strongly prefer full-length tracks (>= 90s) over short clips/previews
      const fullCandidates = candidates.filter((t) => (t.duration ?? 0) >= 90_000);
      const min60Candidates = candidates.filter((t) => (t.duration ?? 0) >= 60_000);
      const pool = fullCandidates.length > 0 ? fullCandidates : min60Candidates.length > 0 ? min60Candidates : candidates;

      const ranked = [...pool].sort((a, b) => {
        const sa = scoreTrackCandidate({
          title: a.title ?? '',
          durationSec: typeof a.duration === 'number' && a.duration > 0 ? Math.round(a.duration / 1000) : null,
          query: cleaned,
          expectedDurationSec,
        });
        const sb = scoreTrackCandidate({
          title: b.title ?? '',
          durationSec: typeof b.duration === 'number' && b.duration > 0 ? Math.round(b.duration / 1000) : null,
          query: cleaned,
          expectedDurationSec,
        });
        return sb - sa;
      });

      for (const candidate of ranked.slice(0, 5)) {
        const streamUrl = await pickSoundCloudStreamUrl(candidate, clientId);
        if (streamUrl) {
          return { streamUrl, track: candidate };
        }
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

async function searchAudiusStream(
  query: string,
  expectedDurationSec?: number | null
): Promise<{ streamUrl: string; title: string; artist: string; durationSec: number | null; thumb: string | null } | null> {
  const cleaned = cleanSearchQuery(query) || query.trim();
  if (!cleaned) return null;

  try {
    const apiUrl = `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(cleaned)}&limit=10&app_name=ViennaBot`;
    const res = await fetch(apiUrl, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      data?: Array<{
        id?: string;
        title?: string;
        duration?: number;
        user?: { name?: string };
        artwork?: { '480x480'?: string };
      }>;
    };
    const items = (json.data ?? []).filter((t) => Boolean(t.id && t.title));
    if (items.length === 0) return null;
    const fullItems = items.filter((t) => typeof t.duration !== 'number' || t.duration >= 90);
    const pool = fullItems.length > 0 ? fullItems : items;
    const ranked = [...pool].sort((a, b) => {
      const sa = scoreTrackCandidate({
        title: a.title ?? '',
        durationSec: typeof a.duration === 'number' ? a.duration : null,
        query: cleaned,
        expectedDurationSec,
      });
      const sb = scoreTrackCandidate({
        title: b.title ?? '',
        durationSec: typeof b.duration === 'number' ? b.duration : null,
        query: cleaned,
        expectedDurationSec,
      });
      return sb - sa;
    });
    const best = ranked[0];
    if (!best?.id || !best.title) return null;
    const streamUrl = `https://discoveryprovider.audius.co/v1/tracks/${encodeURIComponent(best.id)}/stream?app_name=ViennaBot`;
    if (!isSafeHttpsUrl(streamUrl)) return null;
    const thumb = best.artwork?.['480x480'] && isSafeHttpsUrl(best.artwork['480x480']) ? best.artwork['480x480'] : null;
    return {
      streamUrl,
      title: best.title,
      artist: best.user?.name || 'Audius',
      durationSec: typeof best.duration === 'number' ? best.duration : null,
      thumb,
    };
  } catch {
    return null;
  }
}

async function resolveSpotifyShortLink(shortUrl: string): Promise<string | null> {
  try {
    const res = await fetch(shortUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    const loc = res.headers.get('location');
    if (!loc) return null;
    const next = isSafeHttpsUrl(loc);
    if (!next || !SPOTIFY_HOSTS.has(next.hostname.toLowerCase())) return null;
    return next.toString();
  } catch {
    return null;
  }
}

async function resolveSpotifyTracks(
  kind: Extract<DetectedQueryKind, { kind: 'spotify' }>,
  requestedBy: string
): Promise<InternalTrack[]> {
  let effective = kind;
  if (kind.spotifyType === 'short') {
    const expanded = await resolveSpotifyShortLink(kind.url);
    if (!expanded) {
      throw new Error('Tidak dapat membuka tautan pendek Spotify tersebut.');
    }
    const redetected = detectMusicQueryKind(expanded);
    if (redetected.kind !== 'spotify' || redetected.spotifyType === 'short') {
      throw new Error('Tautan Spotify tidak mengarah ke track/album/playlist yang valid.');
    }
    effective = redetected;
  }

  if (!effective.id) {
    throw new Error('ID track/playlist Spotify tidak ditemukan.');
  }

  const embedUrl = `https://open.spotify.com/embed/${effective.spotifyType}/${encodeURIComponent(effective.id)}`;
  const res = await fetch(embedUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; ViennaBot/1.0)',
      Accept: 'text/html',
    },
    signal: AbortSignal.timeout(7000),
  });

  let parsedItems: ParsedSpotifyTrackItem[] = [];
  if (res.ok) {
    const html = await res.text();
    parsedItems = parseSpotifyEmbedHtml(html, effective.spotifyType as 'track' | 'playlist' | 'album');
  }

  if (parsedItems.length === 0) {
    const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(effective.url)}`;
    const oRes = await fetch(oembedUrl, { signal: AbortSignal.timeout(6000) });
    if (oRes.ok) {
      const oData = (await oRes.json()) as { title?: string; thumbnail_url?: string };
      if (oData.title?.trim()) {
        parsedItems = [
          {
            title: oData.title.trim(),
            artist: 'Spotify',
            durationSec: null,
            thumbnailUrl: oData.thumbnail_url && isSafeHttpsUrl(oData.thumbnail_url) ? oData.thumbnail_url : null,
          },
        ];
      }
    }
  }

  if (parsedItems.length === 0) {
    throw new Error('Gagal membaca info lagu dari Spotify. Pastikan link bersifat publik.');
  }

  return parsedItems.map((item) => ({
    id: crypto.randomUUID().slice(0, 8),
    title: item.title.slice(0, 180),
    artist: item.artist.slice(0, 120),
    url: effective.url,
    source: 'spotify',
    durationSec: item.durationSec,
    durationFormatted: formatSeconds(item.durationSec),
    thumbnailUrl: item.thumbnailUrl,
    requestedBy,
    audioLookupQuery: `${item.artist !== 'Spotify' ? item.artist + ' - ' : ''}${item.title}`,
  }));
}

async function resolveExternalPageAsSearchTrack(
  rawUrl: string,
  source: MusicSourceKind,
  allowedHosts: Set<string>,
  requestedBy: string
): Promise<InternalTrack[]> {
  const safe = isSafeHttpsUrl(rawUrl);
  if (!safe || !allowedHosts.has(safe.hostname.toLowerCase())) {
    throw new Error('Host tautan musik tidak valid.');
  }

  let targetUrl = safe.toString();
  if (safe.hostname.toLowerCase() === 'on.soundcloud.com') {
    const res = await fetch(targetUrl, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    const loc = res.headers.get('location');
    const next = loc ? isSafeHttpsUrl(loc) : null;
    if (next && SOUNDCLOUD_HOSTS.has(next.hostname.toLowerCase())) {
      targetUrl = next.toString();
    }
  }

  if (source === 'soundcloud') {
    // First try direct SoundCloud API v2 resolution for full metadata & native playback
    const direct = await resolveSoundCloudStreamByUrl(targetUrl);
    if (direct?.track?.title) {
      const sc = direct.track;
      const scTitle = direct.track.title.trim();
      const durSec = typeof sc.duration === 'number' && sc.duration > 0 ? Math.round(sc.duration / 1000) : null;
      const thumb = sc.artwork_url && isSafeHttpsUrl(sc.artwork_url) ? sc.artwork_url : null;
      return [
        {
          id: crypto.randomUUID().slice(0, 8),
          title: scTitle.slice(0, 180),
          artist: (sc.user?.username ?? 'SoundCloud').trim().slice(0, 120),
          url: sc.permalink_url && isSafeHttpsUrl(sc.permalink_url) ? sc.permalink_url : targetUrl,
          source: 'soundcloud',
          durationSec: durSec,
          durationFormatted: formatSeconds(durSec),
          thumbnailUrl: thumb,
          requestedBy,
          audioLookupQuery: `${scTitle} ${sc.user?.username ?? ''}`.trim(),
        },
      ];
    }

    const oRes = await fetch(
      `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(targetUrl)}`,
      { signal: AbortSignal.timeout(6000) }
    );
    if (oRes.ok) {
      const oData = (await oRes.json()) as {
        title?: string;
        author_name?: string;
        thumbnail_url?: string;
      };
      if (oData.title?.trim()) {
        const title = oData.title.trim().slice(0, 180);
        const artist = (oData.author_name ?? 'SoundCloud').trim().slice(0, 120);
        return [
          {
            id: crypto.randomUUID().slice(0, 8),
            title,
            artist,
            url: targetUrl,
            source: 'soundcloud',
            durationSec: null,
            durationFormatted: 'LIVE / —',
            thumbnailUrl: oData.thumbnail_url && isSafeHttpsUrl(oData.thumbnail_url) ? oData.thumbnail_url : null,
            requestedBy,
            audioLookupQuery: `${title} ${artist !== 'SoundCloud' ? artist : ''}`.trim(),
          },
        ];
      }
    }
  }

  const pageRes = await fetch(targetUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ViennaBot/1.0)', Accept: 'text/html' },
    redirect: 'manual',
    signal: AbortSignal.timeout(6000),
  });
  if (pageRes.ok) {
    const html = (await pageRes.text()).slice(0, 120_000);
    const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1];
    const ogImage = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1];
    if (ogTitle) {
      const cleanTitle = decodeHtmlEntities(ogTitle)
        .replace(/\s*\|\s*Listen online.*$/i, '')
        .replace(/\s+on Apple Music$/i, '')
        .replace(/\s+-\s+Deezer$/i, '')
        .slice(0, 180);
      return [
        {
          id: crypto.randomUUID().slice(0, 8),
          title: cleanTitle,
          artist: source === 'soundcloud' ? 'SoundCloud' : 'Streaming',
          url: targetUrl,
          source,
          durationSec: null,
          durationFormatted: 'LIVE / —',
          thumbnailUrl: ogImage && isSafeHttpsUrl(ogImage) ? ogImage : null,
          requestedBy,
          audioLookupQuery: cleanTitle,
        },
      ];
    }
  }

  throw new Error('Tidak dapat membaca judul lagu dari tautan tersebut. Coba ketik judul lagunya secara langsung.');
}

function mapYouTubeVideoToTrack(
  video: {
    title?: string;
    url?: string;
    duration?: number;
    durationFormatted?: string;
    channel?: { name?: string };
    thumbnail?: { url?: string };
  },
  requestedBy: string
): InternalTrack | null {
  const url = video.url?.trim();
  const title = video.title?.trim();
  if (!url || !title) return null;
  const durationSec = typeof video.duration === 'number' && video.duration > 0 ? Math.round(video.duration / 1000) : null;
  const thumb = video.thumbnail?.url && isSafeHttpsUrl(video.thumbnail.url) ? video.thumbnail.url : null;
  return {
    id: crypto.randomUUID().slice(0, 8),
    title: title.slice(0, 180),
    artist: (video.channel?.name ?? 'YouTube').slice(0, 120),
    url,
    source: 'youtube',
    durationSec,
    durationFormatted: video.durationFormatted || formatSeconds(durationSec),
    thumbnailUrl: thumb,
    requestedBy,
    audioLookupQuery: cleanSearchQuery(title) || title,
  };
}

async function resolveSingleYouTubeVideo(videoUrl: string, requestedBy: string): Promise<InternalTrack> {
  try {
    const info = await getYtdl().getInfo(videoUrl);
    const d = info.videoDetails;
    const durationSec = Number(d.lengthSeconds) > 0 ? Number(d.lengthSeconds) : null;
    const thumb = d.thumbnails?.[d.thumbnails.length - 1]?.url ?? null;
    const cleanTitle = (d.title || 'YouTube Audio').slice(0, 180);
    return {
      id: crypto.randomUUID().slice(0, 8),
      title: cleanTitle,
      artist: (d.author?.name || 'YouTube').slice(0, 120),
      url: d.url || videoUrl,
      source: 'youtube',
      durationSec,
      durationFormatted: formatSeconds(durationSec),
      thumbnailUrl: thumb && isSafeHttpsUrl(thumb) ? thumb : null,
      requestedBy,
      audioLookupQuery: cleanSearchQuery(cleanTitle) || cleanTitle,
    };
  } catch {
    const vid = await YouTube.getVideo(videoUrl).catch(() => null);
    if (vid) {
      const mapped = mapYouTubeVideoToTrack(vid, requestedBy);
      if (mapped) return mapped;
    }
    const oRes = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`,
      { signal: AbortSignal.timeout(5000) }
    ).catch(() => null);
    if (oRes?.ok) {
      const oData = (await oRes.json()) as { title?: string; author_name?: string; thumbnail_url?: string };
      if (oData.title?.trim()) {
        const title = oData.title.trim().slice(0, 180);
        return {
          id: crypto.randomUUID().slice(0, 8),
          title,
          artist: (oData.author_name ?? 'YouTube').slice(0, 120),
          url: videoUrl,
          source: 'youtube',
          durationSec: null,
          durationFormatted: 'LIVE / —',
          thumbnailUrl: oData.thumbnail_url && isSafeHttpsUrl(oData.thumbnail_url) ? oData.thumbnail_url : null,
          requestedBy,
          audioLookupQuery: cleanSearchQuery(title) || title,
        };
      }
    }
    throw new Error('Video YouTube tidak ditemukan atau dibatasi usia/wilayah.');
  }
}

function normalizeTrackKey(track: Pick<InternalTrack, 'title' | 'url'>): string {
  return `${track.url.toLowerCase()}::${cleanSearchQuery(track.title).toLowerCase()}`;
}

async function searchSoundCloudCandidates(query: string, limit = 10): Promise<InternalTrack[]> {
  const cleaned = cleanSearchQuery(query) || query.trim();
  if (!cleaned) return [];
  const clientId = await getSoundCloudClientId();
  if (!clientId) return [];
  try {
    const apiUrl = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(cleaned)}&limit=${limit}&client_id=${encodeURIComponent(clientId)}`;
    const res = await fetch(apiUrl, { signal: AbortSignal.timeout(7000) });
    if (!res.ok) return [];
    const data = (await res.json()) as { collection?: SoundCloudTrackObject[] };
    const out: InternalTrack[] = [];
    for (const sc of data.collection ?? []) {
      if (!sc.title || !isFullLengthSoundCloudTrack(sc)) {
        continue;
      }
      if ((sc.duration ?? 0) < 90_000) continue;
      if (isShortPreviewTitle(sc.title, cleaned)) continue;
      const durSec = typeof sc.duration === 'number' && sc.duration > 0 ? Math.round(sc.duration / 1000) : null;
      const thumb = sc.artwork_url && isSafeHttpsUrl(sc.artwork_url) ? sc.artwork_url : null;
      const title = sc.title.trim().slice(0, 180);
      out.push({
        id: crypto.randomUUID().slice(0, 8),
        title,
        artist: (sc.user?.username || 'SoundCloud').slice(0, 120),
        url: sc.permalink_url && isSafeHttpsUrl(sc.permalink_url) ? sc.permalink_url : `https://soundcloud.com/search?q=${encodeURIComponent(cleaned)}`,
        source: 'soundcloud',
        durationSec: durSec,
        durationFormatted: formatSeconds(durSec),
        thumbnailUrl: thumb,
        requestedBy: 'Autoplay (Otomatis)',
        audioLookupQuery: `${title} ${sc.user?.username ?? ''}`.trim(),
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function findRelatedTracks(
  seedTrack: InternalTrack | null,
  excludeKeys: Set<string>,
  requestedBy: string,
  maxCount = 1
): Promise<InternalTrack[]> {
  const seedTitle = seedTrack ? cleanSearchQuery(seedTrack.title) : '';
  const seedArtist = seedTrack?.artist && !/^(youtube|spotify|soundcloud|streaming|audius)$/i.test(seedTrack.artist.trim())
    ? seedTrack.artist.replace(/\s*(channel|official|vevo|music)$/i, '').trim()
    : '';
  const candidateQueries: string[] = [];
  if (seedArtist) {
    candidateQueries.push(`${seedArtist} lagu`);
  }
  if (seedTitle) {
    candidateQueries.push(seedTitle.split(/\s+/).slice(0, 4).join(' '));
  }
  if (candidateQueries.length === 0) {
    const startIdx = crypto.randomInt(0, AUTOPLAY_FALLBACK_QUERIES.length);
    candidateQueries.push(AUTOPLAY_FALLBACK_QUERIES[startIdx]);
    candidateQueries.push(AUTOPLAY_FALLBACK_QUERIES[(startIdx + 1) % AUTOPLAY_FALLBACK_QUERIES.length]);
  }

  const collected: InternalTrack[] = [];
  const seenLocal = new Set(excludeKeys);

  const acceptCandidate = (t: InternalTrack): boolean => {
    const key = normalizeTrackKey(t);
    const titleKey = cleanSearchQuery(t.title).toLowerCase();
    if (seenLocal.has(key) || (titleKey && seenLocal.has(`title::${titleKey}`))) {
      return false;
    }
    if (t.durationSec !== null && (t.durationSec < 60 || t.durationSec > 15 * 60)) {
      return false;
    }
    seenLocal.add(key);
    if (titleKey) seenLocal.add(`title::${titleKey}`);
    collected.push({ ...t, requestedBy });
    return true;
  };

  for (const q of candidateQueries) {
    if (collected.length >= maxCount) break;
    const ytResults = await YouTube.search(q, { limit: Math.max(12, maxCount + 4), type: 'video' }).catch(() => []);
    const shuffledYt = [...ytResults];
    for (let i = shuffledYt.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [shuffledYt[i], shuffledYt[j]] = [shuffledYt[j], shuffledYt[i]];
    }
    for (const vid of shuffledYt) {
      if (collected.length >= maxCount) break;
      const mapped = mapYouTubeVideoToTrack(vid, requestedBy);
      if (mapped) acceptCandidate(mapped);
    }

    if (collected.length < maxCount) {
      const scResults = await searchSoundCloudCandidates(q, 10);
      for (const sc of scResults) {
        if (collected.length >= maxCount) break;
        acceptCandidate(sc);
      }
    }
  }

  // Last-resort fallback: pick from general popular Indonesian/chill queries if seed gave nothing
  if (collected.length === 0) {
    const fallbackQuery = AUTOPLAY_FALLBACK_QUERIES[crypto.randomInt(0, AUTOPLAY_FALLBACK_QUERIES.length)];
    const ytFallback = await YouTube.search(fallbackQuery, { limit: 10, type: 'video' }).catch(() => []);
    for (const vid of ytFallback) {
      if (collected.length >= maxCount) break;
      const mapped = mapYouTubeVideoToTrack(vid, requestedBy);
      if (mapped) acceptCandidate(mapped);
    }
    if (collected.length === 0) {
      const scFallback = await searchSoundCloudCandidates(fallbackQuery, 10);
      for (const sc of scFallback) {
        if (collected.length >= maxCount) break;
        acceptCandidate(sc);
      }
    }
  }

  return collected.slice(0, maxCount);
}

export async function resolveMusicTracks(
  rawQuery: string,
  requestedBy: string
): Promise<InternalTrack[]> {
  const detected = detectMusicQueryKind(rawQuery);
  if (detected.kind === 'invalid_url') {
    throw new Error(detected.error);
  }

  if (detected.kind === 'spotify') {
    return resolveSpotifyTracks(detected, requestedBy);
  }

  if (detected.kind === 'soundcloud') {
    return resolveExternalPageAsSearchTrack(detected.url, 'soundcloud', SOUNDCLOUD_HOSTS, requestedBy);
  }

  if (detected.kind === 'other_music_url') {
    return resolveExternalPageAsSearchTrack(detected.url, 'other', OTHER_MUSIC_HOSTS, requestedBy);
  }

  if (detected.kind === 'direct_audio') {
    const parsed = new URL(detected.url);
    const fileName = decodeURIComponent(parsed.pathname.split('/').pop() || 'Audio Stream');
    return [
      {
        id: crypto.randomUUID().slice(0, 8),
        title: fileName.slice(0, 180),
        artist: parsed.hostname,
        url: detected.url,
        source: 'direct',
        durationSec: null,
        durationFormatted: 'LIVE / STREAM',
        thumbnailUrl: null,
        requestedBy,
      },
    ];
  }

  if (detected.kind === 'youtube_playlist') {
    // Normal YouTube playlist: fetch directly first
    if (!detected.isRadio) {
      const playlist = await YouTube.getPlaylist(detected.url, { fetchAll: false }).catch(() => null);
      const videos = playlist?.videos?.slice(0, MAX_PLAYLIST_IMPORT) ?? [];
      const tracks = videos
        .map((v) => mapYouTubeVideoToTrack(v, requestedBy))
        .filter((t): t is InternalTrack => t !== null);
      if (tracks.length > 0) {
        return tracks;
      }
    }

    // Radio/Mix URL (list=RD... / start_radio=1) or failed playlist with seed video ID:
    // resolve the seed song first and build a related Mix playlist automatically!
    if (detected.seedVideoId) {
      const seedUrl = `https://www.youtube.com/watch?v=${detected.seedVideoId}`;
      const seedTrack = await resolveSingleYouTubeVideo(seedUrl, requestedBy);
      const exclude = new Set<string>([
        normalizeTrackKey(seedTrack),
        `title::${cleanSearchQuery(seedTrack.title).toLowerCase()}`,
      ]);
      const related = await findRelatedTracks(seedTrack, exclude, requestedBy, 12).catch(() => []);
      return [seedTrack, ...related];
    }

    // Last try for playlist-only radio URL without seed video ID
    const playlist = await YouTube.getPlaylist(detected.url, { fetchAll: false }).catch(() => null);
    const videos = playlist?.videos?.slice(0, MAX_PLAYLIST_IMPORT) ?? [];
    const tracks = videos
      .map((v) => mapYouTubeVideoToTrack(v, requestedBy))
      .filter((t): t is InternalTrack => t !== null);
    if (tracks.length === 0) {
      throw new Error('Playlist YouTube kosong atau bersifat privat.');
    }
    return tracks;
  }

  if (detected.kind === 'youtube_video') {
    return [await resolveSingleYouTubeVideo(detected.url, requestedBy)];
  }

  // Plain text search: pick the best full-length YouTube match (skip Shorts/previews), with SoundCloud fallback
  const ytResults = await YouTube.search(detected.query, { limit: 8, type: 'video' }).catch(() => []);
  const mappedCandidates = ytResults
    .map((v) => mapYouTubeVideoToTrack(v, requestedBy))
    .filter((t): t is InternalTrack => t !== null);
  const fullYt = mappedCandidates.filter(
    (t) =>
      !isShortPreviewTitle(t.title, detected.query) &&
      (t.durationSec === null || (t.durationSec >= 90 && t.durationSec <= 900))
  );
  const ytPool = fullYt.length > 0 ? fullYt : mappedCandidates;
  ytPool.sort(
    (a, b) =>
      scoreTrackCandidate({ title: b.title, durationSec: b.durationSec, query: detected.query }) -
      scoreTrackCandidate({ title: a.title, durationSec: a.durationSec, query: detected.query })
  );
  if (ytPool[0]) {
    ytPool[0].audioLookupQuery = detected.query;
    return [ytPool[0]];
  }

  const scFound = await searchSoundCloudStream(detected.query);
  if (scFound) {
    const sc = scFound.track;
    const durSec = typeof sc.duration === 'number' && sc.duration > 0 ? Math.round(sc.duration / 1000) : null;
    const thumb = sc.artwork_url && isSafeHttpsUrl(sc.artwork_url) ? sc.artwork_url : null;
    return [
      {
        id: crypto.randomUUID().slice(0, 8),
        title: (sc.title || detected.query).slice(0, 180),
        artist: (sc.user?.username || 'SoundCloud').slice(0, 120),
        url: sc.permalink_url && isSafeHttpsUrl(sc.permalink_url) ? sc.permalink_url : `https://soundcloud.com/search?q=${encodeURIComponent(detected.query)}`,
        source: 'soundcloud',
        durationSec: durSec,
        durationFormatted: formatSeconds(durSec),
        thumbnailUrl: thumb,
        requestedBy,
        audioLookupQuery: detected.query,
      },
    ];
  }

  throw new Error(`Lagu dengan kata kunci "${detected.query}" tidak ditemukan.`);
}

function cleanupCurrentStream(session: GuildMusicSession): void {
  if (session.currentSourceStream) {
    try {
      const s = session.currentSourceStream as { destroy?: () => void };
      s.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
    session.currentSourceStream = null;
  }
  if (session.currentProcess) {
    try {
      session.currentProcess.kill('SIGKILL');
    } catch {
      // Ignore already exited
    }
    session.currentProcess = null;
  }
  session.currentResource = null;
}

function clearIdleTimer(session: GuildMusicSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
}

function scheduleIdleDisconnect(session: GuildMusicSession): void {
  clearIdleTimer(session);
  session.idleTimer = setTimeout(() => {
    if (session.destroyed) return;
    if (!session.nowPlaying && session.queue.length === 0) {
      session.onLog?.('Auto-leave voice channel', `Idle 5 menit di #${session.voiceChannelName}`);
      leaveGuildVoice(session.guildId);
    }
  }, IDLE_DISCONNECT_MS);
  session.idleTimer.unref?.();
}

export function buildFfmpegOpusArgs(
  input:
    | { kind: 'pipe' }
    | { kind: 'url'; url: string }
    | { kind: 'test_tone' },
  volumePercent: number
): string[] {
  const volFactor = Math.max(0.01, Math.min(1.5, volumePercent / 100)).toFixed(2);
  const opusTail = [
    '-vn',
    '-c:a',
    'libopus',
    '-b:a',
    '128k',
    '-vbr',
    'on',
    '-compression_level',
    '5',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-f',
    'ogg',
    '-page_duration',
    '20000',
    'pipe:1',
  ];

  if (input.kind === 'pipe') {
    return ['-loglevel', 'error', '-i', 'pipe:0', '-af', `volume=${volFactor}`, ...opusTail];
  }

  if (input.kind === 'test_tone') {
    return [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=523.25:duration=2.5',
      '-af',
      'volume=0.35,afade=t=in:ss=0:d=0.2,afade=t=out:st=2.0:d=0.5',
      ...opusTail,
    ];
  }

  const isHls = /\.m3u8(\?.*)?$/i.test(input.url) || /\/playlist\.m3u8/i.test(input.url);
  // FFmpeg 4.4's HLS demuxer drops segments if -reconnect_streamed is enabled; disable persistent keep-alive sockets so proxies cannot drop mid-song.
  const netArgs = isHls
    ? ['-http_persistent', '0', '-rw_timeout', '15000000', '-http_seekable', '0']
    : [
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_on_network_error',
        '1',
        '-reconnect_on_http_error',
        '4xx,5xx',
        '-reconnect_delay_max',
        '5',
        '-rw_timeout',
        '15000000',
      ];

  return [
    '-loglevel',
    'error',
    '-user_agent',
    'Mozilla/5.0 (compatible; ViennaBot/1.0)',
    ...netArgs,
    '-protocol_whitelist',
    FFMPEG_PROTOCOL_WHITELIST,
    '-i',
    input.url,
    '-af',
    `volume=${volFactor}`,
    ...opusTail,
  ];
}

async function spawnVerifiedOpusResource(
  session: GuildMusicSession,
  input:
    | { kind: 'pipe'; stream: NodeJS.ReadableStream }
    | { kind: 'url'; url: string }
    | { kind: 'test_tone' },
  generation?: number
): Promise<AudioResource> {
  const args = buildFfmpegOpusArgs(
    input.kind === 'pipe' ? { kind: 'pipe' } : input,
    session.volume
  );

  const ffmpeg = spawn('ffmpeg', args, {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const passthrough = new PassThrough({ highWaterMark: AUDIO_PASSTHROUGH_HIGH_WATER_MARK });
  let stderrTail = '';
  let exited = false;
  let sourceFailed: string | null = null;

  session.currentProcess = ffmpeg;

  ffmpeg.on('error', (err) => {
    if (generation !== undefined && generation !== session.playbackGeneration) return;
    session.lastError = `FFmpeg gagal dijalankan: ${err.message}`;
    session.onLog?.('FFmpeg error', err.message);
  });

  ffmpeg.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-400);
  });

  ffmpeg.on('close', (code) => {
    exited = true;
    if (generation !== undefined && generation !== session.playbackGeneration) return;
    if (code && code !== 0 && !session.destroyed && session.currentProcess === ffmpeg) {
      const detail = stderrTail.trim() || sourceFailed || `FFmpeg exited with code ${code}`;
      session.lastError = detail;
      session.onLog?.('Audio stream berhenti error', detail);
    }
  });

  ffmpeg.stdin.on('error', () => {
    // Ignore EPIPE when track is skipped or stopped early
  });

  if (input.kind === 'pipe') {
    session.currentSourceStream = input.stream;
    input.stream.on('error', (err) => {
      sourceFailed = err.message;
      if (generation !== undefined && generation !== session.playbackGeneration) return;
      session.lastError = `Stream audio terputus: ${err.message}`;
      try {
        ffmpeg.kill('SIGKILL');
      } catch {
        // Ignore
      }
    });
    input.stream.pipe(ffmpeg.stdin);
  } else {
    ffmpeg.stdin.end();
  }

  // First-chunk watchdog: confirm FFmpeg actually delivers playable Ogg/Opus bytes before claiming "Playing".
  // This catches silent HTTP 403 / empty HLS / stalled YouTube downloads so fallback kicks in automatically!
  const firstChunk = await new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, chunk?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ffmpeg.stdout.off('data', onData);
      ffmpeg.off('close', onClose);
      ffmpeg.off('error', onError);
      if (err) reject(err);
      else resolve(chunk!);
    };

    const onData = (chunk: Buffer) => {
      if (chunk.length > 0) finish(null, chunk);
    };
    const onClose = (code: number | null) => {
      const detail = stderrTail.trim() || sourceFailed || `Stream kosong (code ${code ?? 'unknown'})`;
      finish(new Error(detail));
    };
    const onError = (err: Error) => finish(err);
    const timer = setTimeout(() => {
      finish(new Error('Timeout menunggu data audio (8 detik)'));
    }, 8000);
    timer.unref?.();

    ffmpeg.stdout.on('data', onData);
    ffmpeg.on('close', onClose);
    ffmpeg.on('error', onError);
  }).catch((err: unknown) => {
    try {
      ffmpeg.kill('SIGKILL');
    } catch {
      // Ignore
    }
    if (session.currentProcess === ffmpeg) {
      session.currentProcess = null;
    }
    if (input.kind === 'pipe' && session.currentSourceStream === input.stream) {
      try {
        (input.stream as { destroy?: () => void }).destroy?.();
      } catch {
        // Ignore
      }
      session.currentSourceStream = null;
    }
    passthrough.destroy();
    throw err instanceof Error ? err : new Error(String(err));
  });

  if (
    session.destroyed ||
    exited ||
    (generation !== undefined && generation !== session.playbackGeneration)
  ) {
    try {
      ffmpeg.kill('SIGKILL');
    } catch {
      // Ignore
    }
    passthrough.destroy();
    throw new Error('Pemutaran dibatalkan karena lagu berganti.');
  }

  passthrough.write(firstChunk);
  ffmpeg.stdout.pipe(passthrough);

  const resource = createAudioResource(passthrough, {
    inputType: StreamType.OggOpus,
    inlineVolume: false,
    silencePaddingFrames: 5,
  });
  session.currentResource = resource;
  return resource;
}

async function resolvePlayableResource(
  session: GuildMusicSession,
  track: InternalTrack,
  generation: number
): Promise<{ resource: AudioResource; engineLabel: string }> {
  const stillCurrent = () => !session.destroyed && generation === session.playbackGeneration;

  // 1. Direct HTTPS audio file / stream
  if (track.source === 'direct') {
    if (!isSafeHttpsUrl(track.url)) {
      throw new Error('URL audio langsung tidak aman.');
    }
    return {
      resource: await spawnVerifiedOpusResource(session, { kind: 'url', url: track.url }, generation),
      engineLabel: 'Direct Audio',
    };
  }

  // 2. Direct SoundCloud link -> native SoundCloud stream first!
  if (track.source === 'soundcloud' && isSafeHttpsUrl(track.url) && SOUNDCLOUD_HOSTS.has(new URL(track.url).hostname.toLowerCase())) {
    const scDirect = await resolveSoundCloudStreamByUrl(track.url);
    if (!stillCurrent()) throw new Error('Pemutaran dibatalkan.');
    if (scDirect?.streamUrl) {
      try {
        return {
          resource: await spawnVerifiedOpusResource(session, { kind: 'url', url: scDirect.streamUrl }, generation),
          engineLabel: 'SoundCloud',
        };
      } catch {
        // Fall through to search fallbacks
      }
    }
  }

  // 3. Try YouTube stream when not currently in a 403/bot-check cooldown window
  const lookupQuery = track.audioLookupQuery || `${track.artist} ${track.title}`.trim();
  const attemptYouTube = async (ytUrl: string): Promise<AudioResource> => {
    if (Date.now() < youtubeAudioBlockedUntil) {
      throw new Error('YouTube audio sedang dibatasi sementara (mode cadangan aktif).');
    }
    const ytdl = getYtdl();
    let timer: NodeJS.Timeout | null = null;
    const info = await Promise.race([
      ytdl.getInfo(ytUrl),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('YouTube info timeout')), YOUTUBE_INFO_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (!stillCurrent()) throw new Error('Pemutaran dibatalkan.');
    const audioStream = ytdl.download(info, {
      quality: Quality.HighestAudio,
      filter: { hasAudio: true, hasVideo: false },
    });
    return spawnVerifiedOpusResource(session, { kind: 'pipe', stream: audioStream }, generation);
  };

  const maybeTripYouTubeCooldown = (reason: string) => {
    if (/403|not a bot|sign in|timeout|visionos|forbidden/i.test(reason)) {
      youtubeAudioBlockedUntil = Date.now() + YOUTUBE_AUDIO_COOLDOWN_MS;
    }
  };

  let ytFailureReason = '';
  if (track.source === 'youtube' && Date.now() >= youtubeAudioBlockedUntil) {
    try {
      const resource = await attemptYouTube(track.url);
      return { resource, engineLabel: 'YouTube' };
    } catch (err) {
      ytFailureReason = err instanceof Error ? err.message : String(err);
      maybeTripYouTubeCooldown(ytFailureReason);
    }
  } else if (lookupQuery && Date.now() >= youtubeAudioBlockedUntil) {
    try {
      const foundList = await YouTube.search(lookupQuery, { limit: 5, type: 'video' }).catch(() => []);
      if (!stillCurrent()) throw new Error('Pemutaran dibatalkan.');
      const mapped = foundList
        .map((v) => mapYouTubeVideoToTrack(v, track.requestedBy))
        .filter((t): t is InternalTrack => t !== null)
        .filter((t) => !isShortPreviewTitle(t.title, lookupQuery));
      mapped.sort(
        (a, b) =>
          scoreTrackCandidate({
            title: b.title,
            durationSec: b.durationSec,
            query: lookupQuery,
            expectedDurationSec: track.durationSec,
          }) -
          scoreTrackCandidate({
            title: a.title,
            durationSec: a.durationSec,
            query: lookupQuery,
            expectedDurationSec: track.durationSec,
          })
      );
      const found = mapped[0];
      if (found?.url) {
        if (!track.thumbnailUrl && found.thumbnailUrl && isSafeHttpsUrl(found.thumbnailUrl)) {
          track.thumbnailUrl = found.thumbnailUrl;
        }
        if (!track.durationSec && found.durationSec) {
          track.durationSec = found.durationSec;
          track.durationFormatted = found.durationFormatted || formatSeconds(found.durationSec);
        }
        const resource = await attemptYouTube(found.url);
        return { resource, engineLabel: 'YouTube' };
      }
    } catch (err) {
      ytFailureReason = err instanceof Error ? err.message : String(err);
      maybeTripYouTubeCooldown(ytFailureReason);
    }
  }

  if (!stillCurrent()) throw new Error('Pemutaran dibatalkan.');

  // 4. Fallback #1: SoundCloud full-track HLS/MP3 matched to expected full duration (never blocked by YouTube 403!)
  if (lookupQuery) {
    const scFallback = await searchSoundCloudStream(lookupQuery, track.durationSec);
    if (!stillCurrent()) throw new Error('Pemutaran dibatalkan.');
    if (scFallback?.streamUrl) {
      const scDurSec =
        typeof scFallback.track.duration === 'number' && scFallback.track.duration > 0
          ? Math.round(scFallback.track.duration / 1000)
          : null;
      if (!track.thumbnailUrl && scFallback.track.artwork_url && isSafeHttpsUrl(scFallback.track.artwork_url)) {
        track.thumbnailUrl = scFallback.track.artwork_url;
      }
      if (!track.durationSec && scDurSec) {
        track.durationSec = scDurSec;
        track.durationFormatted = formatSeconds(scDurSec);
      }
      try {
        return {
          resource: await spawnVerifiedOpusResource(session, { kind: 'url', url: scFallback.streamUrl }, generation),
          engineLabel: 'SoundCloud',
        };
      } catch {
        // Continue to Audius fallback if this SoundCloud stream failed to yield audio bytes
      }
    }
  }

  if (!stillCurrent()) throw new Error('Pemutaran dibatalkan.');

  // 5. Fallback #2: Audius open streaming API (full-track ranked)
  if (lookupQuery) {
    const audiusFallback = await searchAudiusStream(lookupQuery, track.durationSec);
    if (!stillCurrent()) throw new Error('Pemutaran dibatalkan.');
    if (audiusFallback?.streamUrl) {
      if (!track.thumbnailUrl && audiusFallback.thumb) {
        track.thumbnailUrl = audiusFallback.thumb;
      }
      if (!track.durationSec && audiusFallback.durationSec) {
        track.durationSec = audiusFallback.durationSec;
        track.durationFormatted = formatSeconds(audiusFallback.durationSec);
      }
      return {
        resource: await spawnVerifiedOpusResource(session, { kind: 'url', url: audiusFallback.streamUrl }, generation),
        engineLabel: 'Audius',
      };
    }
  }

  throw new Error(
    ytFailureReason.includes('not a bot')
      ? `YouTube memblokir IP server untuk lagu "${track.title}" dan alternatif tidak ditemukan di SoundCloud/Audius.`
      : `Tidak dapat memutar audio untuk "${track.title}" (${ytFailureReason || 'sumber tidak tersedia'}).`
  );
}

function recordPlayedHistory(session: GuildMusicSession, track: InternalTrack): void {
  if (track.id === 'test-tone') return;
  session.lastPlayedTrack = track;
  const key = normalizeTrackKey(track);
  const titleKey = `title::${cleanSearchQuery(track.title).toLowerCase()}`;
  session.history.push(key);
  if (titleKey !== 'title::') session.history.push(titleKey);
  if (session.history.length > MAX_HISTORY_LENGTH * 2) {
    session.history = session.history.slice(-MAX_HISTORY_LENGTH * 2);
  }
}

async function notifyAutoplayTrack(session: GuildMusicSession): Promise<void> {
  const ch = session.textChannel as { send?: (payload: Record<string, unknown>) => Promise<unknown> } | null;
  if (!ch || typeof ch.send !== 'function' || !session.nowPlaying) return;
  const snap = getMusicSnapshot(session.guildId);
  await ch
    .send({
      content: `📻 **Autoplay** memutar lagu otomatis: **${session.nowPlaying.title}**`,
      embeds: [buildNowPlayingEmbed(snap)],
      components: buildMusicControlRows(snap),
    })
    .catch(() => undefined);
}

async function playNextTrack(session: GuildMusicSession): Promise<string | null> {
  if (session.destroyed) return 'Sesi voice sudah berakhir.';
  const generation = ++session.playbackGeneration;
  session.isAdvancing = true;
  cleanupCurrentStream(session);

  try {
    let next = session.queue.shift() ?? null;
    let startedViaAutoplay = false;

    if (!next) {
      const canAutoplay =
        session.autoplay &&
        !session.suppressAutoplayOnce &&
        !session.autoplayInFlight &&
        session.lastPlayedTrack?.id !== 'test-tone';

      if (canAutoplay) {
        session.autoplayInFlight = true;
        try {
          const picked = await findRelatedTracks(
            session.lastPlayedTrack,
            new Set(session.history),
            'Autoplay (Otomatis)',
            1
          );
          if (picked[0] && !session.destroyed && generation === session.playbackGeneration && session.queue.length === 0) {
            next = picked[0];
            startedViaAutoplay = true;
          }
        } catch {
          // Ignore autoplay lookup failure and fall back to idle
        } finally {
          session.autoplayInFlight = false;
        }
      }
      if (generation === session.playbackGeneration) {
        session.suppressAutoplayOnce = false;
      }
    }

    if (generation !== session.playbackGeneration || session.destroyed) {
      return null;
    }

    if (!next) {
      session.nowPlaying = null;
      session.state = 'idle';
      scheduleIdleDisconnect(session);
      return null;
    }

    clearIdleTimer(session);
    session.nowPlaying = next;
    session.state = 'buffering';
    session.lastError = null;
    recordPlayedHistory(session, next);

    try {
      const { resource, engineLabel } = await resolvePlayableResource(session, next, generation);
      if (session.destroyed || generation !== session.playbackGeneration) {
        cleanupCurrentStream(session);
        return null;
      }
      session.player.play(resource);
      session.state = 'playing';
      session.consecutiveErrors = 0;
      session.onLog?.(
        `${startedViaAutoplay ? 'Autoplay: ' : 'Memutar: '}${next.title}`,
        `via ${engineLabel} • ${next.requestedBy} • #${session.voiceChannelName}`
      );
      if (startedViaAutoplay) {
        void notifyAutoplayTrack(session);
      }
      return null;
    } catch (err) {
      if (session.destroyed || generation !== session.playbackGeneration) {
        return null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      session.lastError = msg;
      session.consecutiveErrors += 1;
      session.onLog?.('Gagal memutar lagu', `${next.title}: ${msg}`);
      cleanupCurrentStream(session);
      if (session.consecutiveErrors < 3 && (session.queue.length > 0 || (session.autoplay && !session.suppressAutoplayOnce))) {
        return await playNextTrack(session);
      }
      session.nowPlaying = null;
      session.state = 'idle';
      scheduleIdleDisconnect(session);
      return msg;
    }
  } finally {
    if (generation === session.playbackGeneration) {
      session.isAdvancing = false;
    }
  }
}

export async function playVoiceTestTone(
  guild: Guild,
  voiceChannel: VoiceBasedChannel,
  onLog?: MusicLogFn
): Promise<MusicGuildSnapshot> {
  const session = await joinGuildVoiceChannel(guild, voiceChannel, { onLog });
  const generation = ++session.playbackGeneration;
  cleanupCurrentStream(session);
  clearIdleTimer(session);
  session.nowPlaying = {
    id: 'test-tone',
    title: 'Tes Nada Audio (523 Hz)',
    artist: 'Guard Sistem Linux Store Diagnostic',
    url: 'https://discord.com',
    source: 'direct',
    durationSec: 3,
    durationFormatted: '0:03',
    thumbnailUrl: null,
    requestedBy: 'Diagnostik Audio',
  };
  const resource = await spawnVerifiedOpusResource(session, { kind: 'test_tone' }, generation);
  session.player.play(resource);
  session.state = 'playing';
  session.onLog?.('Tes nada audio diputar', `#${voiceChannel.name}`);
  return getMusicSnapshot(guild.id);
}

function attachConnectionListeners(session: GuildMusicSession, connection: VoiceConnection): void {
  connection.on(VoiceConnectionStatus.Disconnected, async (_oldState, newState) => {
    if (session.destroyed || session.connection !== connection) return;

    const isForcedClose =
      newState.reason === VoiceConnectionDisconnectReason.WebSocketClose && newState.closeCode === 4014;

    if (isForcedClose) {
      // Wait briefly in case Discord is moving the bot to another voice channel.
      try {
        await entersState(connection, VoiceConnectionStatus.Connecting, 5000);
        return;
      } catch {
        leaveGuildVoice(session.guildId);
        return;
      }
    }

    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000),
      ]);
    } catch {
      if (session.destroyed || session.connection !== connection) return;
      if (connection.rejoinAttempts < 3) {
        session.onLog?.('Menghubungkan ulang voice...', `Percobaan ${connection.rejoinAttempts + 1} di #${session.voiceChannelName}`);
        connection.rejoin();
        try {
          await entersState(connection, VoiceConnectionStatus.Ready, 10_000);
          return;
        } catch {
          // Fall through to leave cleanly
        }
      }
      leaveGuildVoice(session.guildId);
    }
  });

  connection.on('error', (err) => {
    if (session.destroyed || session.connection !== connection) return;
    session.lastError = `Voice connection error: ${err.message}`;
    session.onLog?.('Voice connection error', err.message);
  });
}

export async function joinGuildVoiceChannel(
  guild: Guild,
  voiceChannel: VoiceBasedChannel,
  options?: { textChannelId?: string | null; textChannel?: TextBasedChannel | null; onLog?: MusicLogFn }
): Promise<GuildMusicSession> {
  ensureSodiumReady();

  // Check bot voice permissions explicitly so users get actionable errors instead of silence
  const me = guild.members?.me;
  if (me && typeof voiceChannel.permissionsFor === 'function') {
    const perms = voiceChannel.permissionsFor(me);
    if (perms) {
      if (!perms.has(PermissionFlagsBits.Connect)) {
        throw new Error(`Bot tidak punya izin **Connect** di voice channel #${voiceChannel.name}.`);
      }
      if (voiceChannel.type === ChannelType.GuildVoice && !perms.has(PermissionFlagsBits.Speak)) {
        throw new Error(`Bot tidak punya izin **Speak** di voice channel #${voiceChannel.name}.`);
      }
    }
  }

  const existing = sessions.get(guild.id);
  if (existing && !existing.destroyed) {
    existing.voiceChannelId = voiceChannel.id;
    existing.voiceChannelName = voiceChannel.name;
    existing.guild = guild;
    if (options?.textChannelId !== undefined) {
      existing.textChannelId = options.textChannelId;
    }
    if (options?.textChannel) {
      existing.textChannel = options.textChannel;
    }
    if (options?.onLog) {
      existing.onLog = options.onLog;
    }
    if (existing.connection.joinConfig.channelId !== voiceChannel.id) {
      const moved = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator as unknown as DiscordGatewayAdapterCreator,
        selfDeaf: false,
        selfMute: false,
      });
      existing.connection = moved;
      attachConnectionListeners(existing, moved);
      moved.subscribe(existing.player);
      await entersState(moved, VoiceConnectionStatus.Ready, 15_000).catch(() => undefined);
    }
    if (voiceChannel.type === ChannelType.GuildStageVoice) {
      await guild.members.me?.voice?.setSuppressed(false).catch(() => undefined);
    }
    return existing;
  }

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator as unknown as DiscordGatewayAdapterCreator,
    selfDeaf: false,
    selfMute: false,
  });

  const player = createAudioPlayer({
    behaviors: {
      noSubscriber: NoSubscriberBehavior.Play,
      maxMissedFrames: 25,
    },
  });

  const session: GuildMusicSession = {
    guildId: guild.id,
    voiceChannelId: voiceChannel.id,
    voiceChannelName: voiceChannel.name,
    textChannelId: options?.textChannel?.id ?? options?.textChannelId ?? null,
    textChannel: options?.textChannel ?? null,
    connection,
    player,
    currentResource: null,
    currentProcess: null,
    currentSourceStream: null,
    nowPlaying: null,
    lastPlayedTrack: null,
    history: [],
    queue: [],
    volume: 85,
    loopMode: 'off',
    autoplay: true,
    suppressAutoplayOnce: false,
    autoplayInFlight: false,
    state: 'idle',
    lastError: null,
    consecutiveErrors: 0,
    playbackGeneration: 0,
    isAdvancing: false,
    idleTimer: null,
    destroyed: false,
    onLog: options?.onLog,
    guild,
  };

  sessions.set(guild.id, session);
  attachConnectionListeners(session, connection);
  connection.subscribe(player);

  player.on(AudioPlayerStatus.Playing, () => {
    if (!session.destroyed) {
      session.state = 'playing';
    }
  });

  player.on(AudioPlayerStatus.Paused, () => {
    if (!session.destroyed) {
      session.state = 'paused';
    }
  });

  player.on(AudioPlayerStatus.Idle, () => {
    if (session.destroyed || session.isAdvancing) return;
    const finished = session.nowPlaying;
    if (finished && finished.id !== 'test-tone') {
      if (session.loopMode === 'track') {
        session.queue.unshift(finished);
      } else if (session.loopMode === 'queue') {
        session.queue.push(finished);
      }
    }
    void playNextTrack(session);
  });

  player.on('error', (err) => {
    if (session.destroyed || session.isAdvancing) return;
    session.lastError = `Pemutar audio error: ${err.message}`;
    session.onLog?.('Error pemutar audio', err.message);
    void playNextTrack(session);
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    if (voiceChannel.type === ChannelType.GuildStageVoice) {
      await guild.members.me?.voice?.setSuppressed(false).catch(() => undefined);
    }
  } catch {
    leaveGuildVoice(guild.id);
    throw new Error(
      `Bot gagal masuk ke voice channel #${voiceChannel.name}. Pastikan bot punya izin Connect & Speak.`
    );
  }

  options?.onLog?.(`Join voice channel #${voiceChannel.name}`, `Server: ${guild.name}`);
  scheduleIdleDisconnect(session);
  return session;
}

export function leaveGuildVoice(guildId: string): boolean {
  const session = sessions.get(guildId);
  if (!session) return false;
  session.destroyed = true;
  clearIdleTimer(session);
  cleanupCurrentStream(session);
  session.queue = [];
  session.nowPlaying = null;
  session.state = 'idle';
  try {
    session.player.stop(true);
  } catch {
    // Ignore
  }
  try {
    session.connection.destroy();
  } catch {
    // Ignore
  }
  sessions.delete(guildId);
  return true;
}

export function destroyAllMusicSessions(): void {
  for (const guildId of Array.from(sessions.keys())) {
    leaveGuildVoice(guildId);
  }
}

export async function enqueueAndPlayTracks(
  guild: Guild,
  voiceChannel: VoiceBasedChannel,
  tracks: InternalTrack[],
  options?: { textChannel?: TextBasedChannel | null; onLog?: MusicLogFn }
): Promise<{ session: GuildMusicSession; added: number; startedNow: boolean; playError: string | null }> {
  const session = await joinGuildVoiceChannel(guild, voiceChannel, {
    textChannelId: options?.textChannel?.id ?? undefined,
    textChannel: options?.textChannel ?? null,
    onLog: options?.onLog,
  });

  const remainingSlots = Math.max(0, MAX_QUEUE_LENGTH - session.queue.length);
  if (remainingSlots <= 0) {
    throw new Error(`Antrean penuh (maksimal ${MAX_QUEUE_LENGTH} lagu).`);
  }

  const toAdd = tracks.slice(0, remainingSlots);
  session.suppressAutoplayOnce = false;
  session.queue.push(...toAdd);
  clearIdleTimer(session);

  const shouldStart = !session.nowPlaying && session.state === 'idle';
  let playError: string | null = null;
  if (shouldStart) {
    playError = await playNextTrack(session);
  }

  return {
    session,
    added: toAdd.length,
    startedNow: shouldStart && !playError,
    playError,
  };
}

export function controlMusic(
  guildId: string,
  action: 'pause' | 'resume' | 'toggle' | 'skip' | 'stop' | 'shuffle' | 'loop' | 'autoplay' | 'volume' | 'remove',
  value?: string | number,
  index?: number
): { ok: boolean; message: string; snapshot: MusicGuildSnapshot } {
  const session = sessions.get(guildId);
  if (!session || session.destroyed) {
    return {
      ok: false,
      message: 'Bot sedang tidak berada di voice channel.',
      snapshot: getMusicSnapshot(guildId),
    };
  }

  switch (action) {
    case 'pause':
      session.player.pause();
      session.state = 'paused';
      return { ok: true, message: 'Lagu dijeda.', snapshot: getMusicSnapshot(guildId) };

    case 'resume':
      session.player.unpause();
      session.state = 'playing';
      return { ok: true, message: 'Lagu dilanjutkan.', snapshot: getMusicSnapshot(guildId) };

    case 'toggle':
      if (session.state === 'paused') {
        session.player.unpause();
        session.state = 'playing';
        return { ok: true, message: 'Lagu dilanjutkan.', snapshot: getMusicSnapshot(guildId) };
      }
      session.player.pause();
      session.state = 'paused';
      return { ok: true, message: 'Lagu dijeda.', snapshot: getMusicSnapshot(guildId) };

    case 'skip': {
      const skipped = session.nowPlaying?.title ?? 'lagu';
      session.suppressAutoplayOnce = false;
      if (session.loopMode === 'track') {
        session.loopMode = 'off';
      }
      session.playbackGeneration += 1;
      // Set isAdvancing before player.stop(true) so synchronous Idle emission does not double-skip.
      session.isAdvancing = true;
      cleanupCurrentStream(session);
      session.player.stop(true);
      void playNextTrack(session);
      return { ok: true, message: `Melewati **${skipped}**.`, snapshot: getMusicSnapshot(guildId) };
    }

    case 'stop':
      session.playbackGeneration += 1;
      session.isAdvancing = false;
      session.queue = [];
      session.loopMode = 'off';
      session.suppressAutoplayOnce = true;
      session.nowPlaying = null;
      session.state = 'idle';
      cleanupCurrentStream(session);
      session.player.stop(true);
      scheduleIdleDisconnect(session);
      return { ok: true, message: 'Pemutaran dihentikan & antrean dikosongkan.', snapshot: getMusicSnapshot(guildId) };

    case 'shuffle': {
      for (let i = session.queue.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [session.queue[i], session.queue[j]] = [session.queue[j], session.queue[i]];
      }
      return { ok: true, message: `Antrean diacak (${session.queue.length} lagu).`, snapshot: getMusicSnapshot(guildId) };
    }

    case 'loop': {
      const requested = typeof value === 'string' ? value : null;
      if (requested === 'off' || requested === 'track' || requested === 'queue') {
        session.loopMode = requested;
      } else {
        const order: MusicLoopMode[] = ['off', 'track', 'queue'];
        session.loopMode = order[(order.indexOf(session.loopMode) + 1) % order.length];
      }
      const label =
        session.loopMode === 'off'
          ? 'Mati'
          : session.loopMode === 'track'
            ? 'Ulangi 1 Lagu'
            : 'Ulangi Antrean';
      return { ok: true, message: `Mode loop: **${label}**.`, snapshot: getMusicSnapshot(guildId) };
    }

    case 'autoplay': {
      const requested = typeof value === 'string' ? value.toLowerCase() : null;
      if (requested === 'on' || requested === 'true' || requested === '1') {
        session.autoplay = true;
      } else if (requested === 'off' || requested === 'false' || requested === '0') {
        session.autoplay = false;
      } else {
        session.autoplay = !session.autoplay;
      }
      session.suppressAutoplayOnce = false;
      // If autoplay was just turned ON while idle, start a random/related song immediately!
      if (session.autoplay && !session.nowPlaying && session.state === 'idle' && session.queue.length === 0) {
        void playNextTrack(session);
      }
      return {
        ok: true,
        message: session.autoplay
          ? 'Autoplay: **AKTIF** (bot otomatis memutar lagu random/terkait saat antrean habis).'
          : 'Autoplay: **MATI**.',
        snapshot: getMusicSnapshot(guildId),
      };
    }

    case 'volume': {
      const raw = Number(value);
      if (!Number.isFinite(raw)) {
        return { ok: false, message: 'Volume harus angka 1–150.', snapshot: getMusicSnapshot(guildId) };
      }
      const clamped = Math.max(1, Math.min(150, Math.round(raw)));
      session.volume = clamped;
      return {
        ok: true,
        message: `Volume diatur ke **${clamped}%** (berlaku mulai lagu berikutnya).`,
        snapshot: getMusicSnapshot(guildId),
      };
    }

    case 'remove': {
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= session.queue.length) {
        return { ok: false, message: 'Indeks lagu di antrean tidak valid.', snapshot: getMusicSnapshot(guildId) };
      }
      const [removed] = session.queue.splice(index, 1);
      return { ok: true, message: `Menghapus **${removed.title}** dari antrean.`, snapshot: getMusicSnapshot(guildId) };
    }
  }
}

export function getMusicSnapshot(guildId: string): MusicGuildSnapshot {
  const session = sessions.get(guildId);
  if (!session || session.destroyed) {
    return {
      guildId,
      connected: false,
      voiceChannelId: null,
      voiceChannelName: null,
      state: 'idle',
      volume: 85,
      loopMode: 'off',
      autoplay: true,
      nowPlaying: null,
      queue: [],
      lastError: null,
    };
  }
  return {
    guildId: session.guildId,
    connected: true,
    voiceChannelId: session.voiceChannelId,
    voiceChannelName: session.voiceChannelName,
    state: session.state,
    volume: session.volume,
    loopMode: session.loopMode,
    autoplay: session.autoplay,
    nowPlaying: session.nowPlaying
      ? {
          id: session.nowPlaying.id,
          title: session.nowPlaying.title,
          artist: session.nowPlaying.artist,
          url: session.nowPlaying.url,
          source: session.nowPlaying.source,
          durationSec: session.nowPlaying.durationSec,
          durationFormatted: session.nowPlaying.durationFormatted,
          thumbnailUrl: session.nowPlaying.thumbnailUrl,
          requestedBy: session.nowPlaying.requestedBy,
        }
      : null,
    queue: session.queue.slice(0, 25).map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.artist,
      url: t.url,
      source: t.source,
      durationSec: t.durationSec,
      durationFormatted: t.durationFormatted,
      thumbnailUrl: t.thumbnailUrl,
      requestedBy: t.requestedBy,
    })),
    lastError: session.lastError,
  };
}

export function isVoiceChannelValid(channel: unknown): channel is VoiceBasedChannel {
  if (!channel || typeof channel !== 'object') return false;
  const type = (channel as { type?: number }).type;
  return type === ChannelType.GuildVoice || type === ChannelType.GuildStageVoice;
}

const SOURCE_LABELS: Record<MusicSourceKind, string> = {
  youtube: 'YouTube',
  spotify: 'Spotify',
  soundcloud: 'SoundCloud',
  direct: 'Direct Audio',
  other: 'Streaming',
};

export function buildNowPlayingEmbed(snapshot: MusicGuildSnapshot): EmbedBuilder {
  const track = snapshot.nowPlaying;
  if (!track) {
    return new EmbedBuilder()
      .setColor(0x6366f1)
      .setTitle('Pemutar Musik Guard Sistem Linux Store')
      .setDescription(
        snapshot.connected
          ? `Terhubung di <#${snapshot.voiceChannelId}>. Gunakan \`/play <link/judul>\` untuk mulai memutar lagu.`
          : 'Tidak ada lagu yang sedang diputar.'
      );
  }

  const loopText =
    snapshot.loopMode === 'track' ? '1 Lagu' : snapshot.loopMode === 'queue' ? 'Antrean' : 'Mati';
  const stateText =
    snapshot.state === 'paused' ? 'Dijeda' : snapshot.state === 'buffering' ? 'Memuat...' : 'Memutar';

  const embed = new EmbedBuilder()
    .setColor(track.source === 'spotify' ? 0x1db954 : track.source === 'youtube' ? 0xff0033 : 0x6366f1)
    .setTitle(`🎵 ${stateText}`)
    .setDescription(`**[${track.title}](${track.url})**\n${track.artist}`)
    .addFields(
      { name: 'Sumber', value: SOURCE_LABELS[track.source], inline: true },
      { name: 'Durasi', value: track.durationFormatted, inline: true },
      { name: 'Volume', value: `${snapshot.volume}%`, inline: true },
      { name: 'Loop', value: loopText, inline: true },
      { name: 'Autoplay', value: snapshot.autoplay ? 'ON' : 'OFF', inline: true },
      { name: 'Antrean', value: `${snapshot.queue.length} lagu`, inline: true },
      { name: 'Diminta oleh', value: track.requestedBy, inline: true }
    );

  if (track.thumbnailUrl && isSafeHttpsUrl(track.thumbnailUrl)) {
    embed.setThumbnail(track.thumbnailUrl);
  }
  return embed;
}

export function buildMusicControlRows(snapshot: MusicGuildSnapshot): ActionRowBuilder<ButtonBuilder>[] {
  const isPaused = snapshot.state === 'paused';
  const loopLabel =
    snapshot.loopMode === 'track' ? 'Loop: Lagu' : snapshot.loopMode === 'queue' ? 'Loop: Queue' : 'Loop: Off';

  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('music:toggle')
      .setLabel(isPaused ? 'Resume' : 'Pause')
      .setStyle(isPaused ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music:skip')
      .setLabel('Skip')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('music:loop')
      .setLabel(loopLabel)
      .setStyle(snapshot.loopMode === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId('music:stop')
      .setLabel('Stop')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId('music:leave')
      .setLabel('Leave')
      .setStyle(ButtonStyle.Danger)
  );
  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('music:autoplay')
      .setLabel(snapshot.autoplay ? 'Autoplay: ON' : 'Autoplay: OFF')
      .setStyle(snapshot.autoplay ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music:shuffle')
      .setLabel('Shuffle')
      .setStyle(ButtonStyle.Secondary)
  );
  return [row1, row2];
}

export function buildQueueEmbed(snapshot: MusicGuildSnapshot): EmbedBuilder {
  const embed = new EmbedBuilder().setColor(0x6366f1).setTitle('Daftar Antrean Musik');
  const lines: string[] = [];
  if (snapshot.nowPlaying) {
    lines.push(
      `**Sedang Diputar:**\n[${snapshot.nowPlaying.title}](${snapshot.nowPlaying.url}) (${snapshot.nowPlaying.durationFormatted}) • ${snapshot.nowPlaying.requestedBy}\n`
    );
  }
  if (snapshot.queue.length === 0) {
    lines.push('Antrean berikutnya kosong. Tambahkan lagu dengan `/play <link/judul>`.');
  } else {
    lines.push('**Berikutnya:**');
    snapshot.queue.slice(0, 15).forEach((t, i) => {
      lines.push(`**${i + 1}.** [${t.title}](${t.url}) (${t.durationFormatted}) — ${SOURCE_LABELS[t.source]}`);
    });
    if (snapshot.queue.length > 15) {
      lines.push(`...dan ${snapshot.queue.length - 15} lagu lainnya.`);
    }
  }
  embed.setDescription(lines.join('\n').slice(0, 4000));
  return embed;
}
