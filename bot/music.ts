import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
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
  connection: VoiceConnection;
  player: AudioPlayer;
  currentResource: AudioResource | null;
  currentProcess: ChildProcessWithoutNullStreams | null;
  currentSourceStream: NodeJS.ReadableStream | null;
  nowPlaying: InternalTrack | null;
  queue: InternalTrack[];
  volume: number;
  loopMode: MusicLoopMode;
  state: 'idle' | 'playing' | 'paused' | 'buffering';
  lastError: string | null;
  consecutiveErrors: number;
  idleTimer: NodeJS.Timeout | null;
  destroyed: boolean;
  onLog?: MusicLogFn;
  guild?: Guild;
}

const MAX_QUEUE_LENGTH = 100;
const MAX_PLAYLIST_IMPORT = 25;
const IDLE_DISCONNECT_MS = 5 * 60 * 1000;
const SOUNDCLOUD_CLIENT_TTL_MS = 6 * 60 * 60 * 1000;
const FFMPEG_PROTOCOL_WHITELIST = 'https,tls,tcp,crypto,http,httpproxy';

const sessions = new Map<string, GuildMusicSession>();
let sharedYtdl: Ytdl | null = null;
let sodiumReadyStarted = false;
let cachedScClientId: { id: string; fetchedAt: number } | null = null;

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
  | { kind: 'youtube_playlist'; url: string }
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
    const vidId = parseVideoId(parsed.toString());
    if (listId && !vidId) {
      return { kind: 'youtube_playlist', url: parsed.toString() };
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

  // Prefer progressive MP3 first, then HLS MP3/AAC (ffmpeg handles both cleanly)
  const ordered = [...transcodings].sort((a, b) => {
    const score = (t: SoundCloudTranscoding) => {
      const proto = t.format?.protocol ?? '';
      const mime = t.format?.mime_type ?? '';
      if (proto === 'progressive' && mime.includes('mpeg')) return 0;
      if (proto === 'progressive') return 1;
      if (proto === 'hls' && mime.includes('mpeg')) return 2;
      if (proto === 'hls' && mime.includes('mp4')) return 3;
      return 4;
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
  query: string
): Promise<{ streamUrl: string; track: SoundCloudTrackObject } | null> {
  const cleaned = cleanSearchQuery(query) || query.trim();
  if (!cleaned) return null;

  let clientId = await getSoundCloudClientId();
  if (!clientId) return null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const apiUrl = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(cleaned)}&limit=8&client_id=${encodeURIComponent(clientId)}`;
      const res = await fetch(apiUrl, { signal: AbortSignal.timeout(7000) });
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        clientId = await getSoundCloudClientId(true);
        if (!clientId) return null;
        continue;
      }
      if (!res.ok) return null;
      const data = (await res.json()) as { collection?: SoundCloudTrackObject[] };
      const candidates = (data.collection ?? []).filter(
        (t) =>
          t.media?.transcodings &&
          t.media.transcodings.length > 0 &&
          t.policy !== 'BLOCK' &&
          t.policy !== 'SNIP'
      );
      // Prefer tracks >= 60s so we don't accidentally pick a tiny 30s preview clip
      const fullCandidates = candidates.filter((t) => (t.duration ?? 0) >= 60_000);
      const list = fullCandidates.length > 0 ? fullCandidates : candidates;

      for (const candidate of list.slice(0, 4)) {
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
  query: string
): Promise<{ streamUrl: string; title: string; artist: string; durationSec: number | null; thumb: string | null } | null> {
  const cleaned = cleanSearchQuery(query) || query.trim();
  if (!cleaned) return null;

  try {
    const apiUrl = `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(cleaned)}&app_name=ViennaBot`;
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
    const first = json.data?.find((t) => t.id && t.title);
    if (!first?.id || !first.title) return null;
    const streamUrl = `https://discoveryprovider.audius.co/v1/tracks/${encodeURIComponent(first.id)}/stream?app_name=ViennaBot`;
    if (!isSafeHttpsUrl(streamUrl)) return null;
    const thumb = first.artwork?.['480x480'] && isSafeHttpsUrl(first.artwork['480x480']) ? first.artwork['480x480'] : null;
    return {
      streamUrl,
      title: first.title,
      artist: first.user?.name || 'Audius',
      durationSec: typeof first.duration === 'number' ? first.duration : null,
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
    const playlist = await YouTube.getPlaylist(detected.url, { fetchAll: false });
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
    try {
      const info = await getYtdl().getInfo(detected.url);
      const d = info.videoDetails;
      const durationSec = Number(d.lengthSeconds) > 0 ? Number(d.lengthSeconds) : null;
      const thumb = d.thumbnails?.[d.thumbnails.length - 1]?.url ?? null;
      const cleanTitle = (d.title || 'YouTube Audio').slice(0, 180);
      return [
        {
          id: crypto.randomUUID().slice(0, 8),
          title: cleanTitle,
          artist: (d.author?.name || 'YouTube').slice(0, 120),
          url: d.url || detected.url,
          source: 'youtube',
          durationSec,
          durationFormatted: formatSeconds(durationSec),
          thumbnailUrl: thumb && isSafeHttpsUrl(thumb) ? thumb : null,
          requestedBy,
          audioLookupQuery: cleanSearchQuery(cleanTitle) || cleanTitle,
        },
      ];
    } catch {
      // Fall back to metadata lookup via youtube-sr or oEmbed so SoundCloud fallback can play it!
      const vid = await YouTube.getVideo(detected.url).catch(() => null);
      if (vid) {
        const mapped = mapYouTubeVideoToTrack(vid, requestedBy);
        if (mapped) return [mapped];
      }
      const oRes = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(detected.url)}&format=json`,
        { signal: AbortSignal.timeout(5000) }
      ).catch(() => null);
      if (oRes?.ok) {
        const oData = (await oRes.json()) as { title?: string; author_name?: string; thumbnail_url?: string };
        if (oData.title?.trim()) {
          const title = oData.title.trim().slice(0, 180);
          return [
            {
              id: crypto.randomUUID().slice(0, 8),
              title,
              artist: (oData.author_name ?? 'YouTube').slice(0, 120),
              url: detected.url,
              source: 'youtube',
              durationSec: null,
              durationFormatted: 'LIVE / —',
              thumbnailUrl: oData.thumbnail_url && isSafeHttpsUrl(oData.thumbnail_url) ? oData.thumbnail_url : null,
              requestedBy,
              audioLookupQuery: cleanSearchQuery(title) || title,
            },
          ];
        }
      }
      throw new Error('Video YouTube tidak ditemukan atau dibatasi usia/wilayah.');
    }
  }

  // Plain text search: prefer YouTube metadata for great thumbnails/titles, with SoundCloud fallback
  const found = await YouTube.searchOne(detected.query).catch(() => null);
  const mapped = found ? mapYouTubeVideoToTrack(found, requestedBy) : null;
  if (mapped) {
    mapped.audioLookupQuery = detected.query;
    return [mapped];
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

function spawnFfmpegPcmResource(
  session: GuildMusicSession,
  input:
    | { kind: 'pipe'; stream: NodeJS.ReadableStream }
    | { kind: 'url'; url: string }
    | { kind: 'test_tone' }
): AudioResource {
  const args =
    input.kind === 'pipe'
      ? [
          '-loglevel',
          'error',
          '-i',
          'pipe:0',
          '-vn',
          '-f',
          's16le',
          '-ar',
          '48000',
          '-ac',
          '2',
          'pipe:1',
        ]
      : input.kind === 'test_tone'
        ? [
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            'sine=frequency=523.25:duration=2.5',
            '-af',
            'volume=0.35,afade=t=in:ss=0:d=0.2,afade=t=out:st=2.0:d=0.5',
            '-f',
            's16le',
            '-ar',
            '48000',
            '-ac',
            '2',
            'pipe:1',
          ]
        : [
            '-loglevel',
            'error',
            '-reconnect',
            '1',
            '-reconnect_streamed',
            '1',
            '-reconnect_delay_max',
            '5',
            '-protocol_whitelist',
            FFMPEG_PROTOCOL_WHITELIST,
            '-i',
            input.url,
            '-vn',
            '-f',
            's16le',
            '-ar',
            '48000',
            '-ac',
            '2',
            'pipe:1',
          ];

  const ffmpeg = spawn('ffmpeg', args, {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  session.currentProcess = ffmpeg;
  let stderrTail = '';

  ffmpeg.on('error', (err) => {
    session.lastError = `FFmpeg gagal dijalankan: ${err.message}`;
    session.onLog?.('FFmpeg error', err.message);
  });

  ffmpeg.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-300);
  });

  ffmpeg.on('close', (code) => {
    if (code && code !== 0 && !session.destroyed && session.currentProcess === ffmpeg) {
      const detail = stderrTail.trim() || `FFmpeg exited with code ${code}`;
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

  const resource = createAudioResource(ffmpeg.stdout, {
    inputType: StreamType.Raw,
    inlineVolume: true,
  });
  resource.volume?.setVolume(session.volume / 100);
  session.currentResource = resource;
  return resource;
}

async function resolvePlayableResource(
  session: GuildMusicSession,
  track: InternalTrack
): Promise<{ resource: AudioResource; engineLabel: string }> {
  // 1. Direct HTTPS audio file / stream
  if (track.source === 'direct') {
    if (!isSafeHttpsUrl(track.url)) {
      throw new Error('URL audio langsung tidak aman.');
    }
    return {
      resource: spawnFfmpegPcmResource(session, { kind: 'url', url: track.url }),
      engineLabel: 'Direct Audio',
    };
  }

  // 2. Direct SoundCloud link -> native SoundCloud stream first!
  if (track.source === 'soundcloud' && isSafeHttpsUrl(track.url) && SOUNDCLOUD_HOSTS.has(new URL(track.url).hostname.toLowerCase())) {
    const scDirect = await resolveSoundCloudStreamByUrl(track.url);
    if (scDirect?.streamUrl) {
      return {
        resource: spawnFfmpegPcmResource(session, { kind: 'url', url: scDirect.streamUrl }),
        engineLabel: 'SoundCloud',
      };
    }
  }

  // 3. Try YouTube stream when we have a YouTube URL or search query
  const lookupQuery = track.audioLookupQuery || `${track.artist} ${track.title}`.trim();
  const attemptYouTube = async (ytUrl: string): Promise<AudioResource> => {
    const ytdl = getYtdl();
    const info = await ytdl.getInfo(ytUrl);
    const audioStream = ytdl.download(info, {
      quality: Quality.HighestAudio,
      filter: { hasAudio: true, hasVideo: false },
    });
    return spawnFfmpegPcmResource(session, { kind: 'pipe', stream: audioStream });
  };

  let ytFailureReason = '';
  if (track.source === 'youtube') {
    try {
      const resource = await attemptYouTube(track.url);
      return { resource, engineLabel: 'YouTube' };
    } catch (err) {
      ytFailureReason = err instanceof Error ? err.message : String(err);
    }
  } else if (lookupQuery) {
    try {
      const found = await YouTube.searchOne(lookupQuery);
      if (found?.url) {
        if (!track.thumbnailUrl && found.thumbnail?.url && isSafeHttpsUrl(found.thumbnail.url)) {
          track.thumbnailUrl = found.thumbnail.url;
        }
        if (!track.durationSec && found.duration > 0) {
          track.durationSec = Math.round(found.duration / 1000);
          track.durationFormatted = found.durationFormatted || formatSeconds(track.durationSec);
        }
        const resource = await attemptYouTube(found.url);
        return { resource, engineLabel: 'YouTube' };
      }
    } catch (err) {
      ytFailureReason = err instanceof Error ? err.message : String(err);
    }
  }

  // 4. Fallback #1: SoundCloud full-track HLS/MP3 (never blocked by YouTube bot-check!)
  if (lookupQuery) {
    const scFallback = await searchSoundCloudStream(lookupQuery);
    if (scFallback?.streamUrl) {
      if (!track.thumbnailUrl && scFallback.track.artwork_url && isSafeHttpsUrl(scFallback.track.artwork_url)) {
        track.thumbnailUrl = scFallback.track.artwork_url;
      }
      if (!track.durationSec && typeof scFallback.track.duration === 'number' && scFallback.track.duration > 0) {
        track.durationSec = Math.round(scFallback.track.duration / 1000);
        track.durationFormatted = formatSeconds(track.durationSec);
      }
      return {
        resource: spawnFfmpegPcmResource(session, { kind: 'url', url: scFallback.streamUrl }),
        engineLabel: 'SoundCloud',
      };
    }
  }

  // 5. Fallback #2: Audius open streaming API
  if (lookupQuery) {
    const audiusFallback = await searchAudiusStream(lookupQuery);
    if (audiusFallback?.streamUrl) {
      if (!track.thumbnailUrl && audiusFallback.thumb) {
        track.thumbnailUrl = audiusFallback.thumb;
      }
      if (!track.durationSec && audiusFallback.durationSec) {
        track.durationSec = audiusFallback.durationSec;
        track.durationFormatted = formatSeconds(audiusFallback.durationSec);
      }
      return {
        resource: spawnFfmpegPcmResource(session, { kind: 'url', url: audiusFallback.streamUrl }),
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

async function playNextTrack(session: GuildMusicSession): Promise<string | null> {
  if (session.destroyed) return 'Sesi voice sudah berakhir.';
  cleanupCurrentStream(session);

  const next = session.queue.shift() ?? null;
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

  try {
    const { resource, engineLabel } = await resolvePlayableResource(session, next);
    if (session.destroyed) {
      cleanupCurrentStream(session);
      return 'Sesi voice sudah berakhir.';
    }
    session.player.play(resource);
    session.state = 'playing';
    session.consecutiveErrors = 0;
    session.onLog?.(
      `Memutar: ${next.title}`,
      `via ${engineLabel} • ${next.requestedBy} • #${session.voiceChannelName}`
    );
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    session.lastError = msg;
    session.consecutiveErrors += 1;
    session.onLog?.('Gagal memutar lagu', `${next.title}: ${msg}`);
    cleanupCurrentStream(session);
    if (session.consecutiveErrors < 3 && session.queue.length > 0) {
      return playNextTrack(session);
    }
    session.nowPlaying = null;
    session.state = 'idle';
    scheduleIdleDisconnect(session);
    return msg;
  }
}

export async function playVoiceTestTone(
  guild: Guild,
  voiceChannel: VoiceBasedChannel,
  onLog?: MusicLogFn
): Promise<MusicGuildSnapshot> {
  const session = await joinGuildVoiceChannel(guild, voiceChannel, { onLog });
  cleanupCurrentStream(session);
  clearIdleTimer(session);
  session.nowPlaying = {
    id: 'test-tone',
    title: 'Tes Nada Audio (523 Hz)',
    artist: 'Vienna Bot Diagnostic',
    url: 'https://discord.com',
    source: 'direct',
    durationSec: 3,
    durationFormatted: '0:03',
    thumbnailUrl: null,
    requestedBy: 'Diagnostik Audio',
  };
  const resource = spawnFfmpegPcmResource(session, { kind: 'test_tone' });
  session.player.play(resource);
  session.state = 'playing';
  session.onLog?.('Tes nada audio diputar', `#${voiceChannel.name}`);
  return getMusicSnapshot(guild.id);
}

export async function joinGuildVoiceChannel(
  guild: Guild,
  voiceChannel: VoiceBasedChannel,
  options?: { textChannelId?: string | null; onLog?: MusicLogFn }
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
      moved.subscribe(existing.player);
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
    behaviors: { noSubscriber: NoSubscriberBehavior.Play },
  });

  const session: GuildMusicSession = {
    guildId: guild.id,
    voiceChannelId: voiceChannel.id,
    voiceChannelName: voiceChannel.name,
    textChannelId: options?.textChannelId ?? null,
    connection,
    player,
    currentResource: null,
    currentProcess: null,
    currentSourceStream: null,
    nowPlaying: null,
    queue: [],
    volume: 85,
    loopMode: 'off',
    state: 'idle',
    lastError: null,
    consecutiveErrors: 0,
    idleTimer: null,
    destroyed: false,
    onLog: options?.onLog,
    guild,
  };

  sessions.set(guild.id, session);
  connection.subscribe(player);

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000),
      ]);
    } catch {
      leaveGuildVoice(guild.id);
    }
  });

  connection.on('error', (err) => {
    session.lastError = `Voice connection error: ${err.message}`;
    session.onLog?.('Voice connection error', err.message);
  });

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
    if (session.destroyed) return;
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
    if (session.destroyed) return;
    session.lastError = `Pemutar audio error: ${err.message}`;
    session.onLog?.('Error pemutar audio', err.message);
    void playNextTrack(session);
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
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
    onLog: options?.onLog,
  });

  const remainingSlots = Math.max(0, MAX_QUEUE_LENGTH - session.queue.length);
  if (remainingSlots <= 0) {
    throw new Error(`Antrean penuh (maksimal ${MAX_QUEUE_LENGTH} lagu).`);
  }

  const toAdd = tracks.slice(0, remainingSlots);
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
  action: 'pause' | 'resume' | 'toggle' | 'skip' | 'stop' | 'shuffle' | 'loop' | 'volume' | 'remove',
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
      if (session.loopMode === 'track') {
        session.loopMode = 'off';
      }
      cleanupCurrentStream(session);
      session.player.stop(true);
      return { ok: true, message: `Melewati **${skipped}**.`, snapshot: getMusicSnapshot(guildId) };
    }

    case 'stop':
      session.queue = [];
      session.loopMode = 'off';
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

    case 'volume': {
      const raw = Number(value);
      if (!Number.isFinite(raw)) {
        return { ok: false, message: 'Volume harus angka 1–150.', snapshot: getMusicSnapshot(guildId) };
      }
      const clamped = Math.max(1, Math.min(150, Math.round(raw)));
      session.volume = clamped;
      session.currentResource?.volume?.setVolume(clamped / 100);
      return { ok: true, message: `Volume diatur ke **${clamped}%**.`, snapshot: getMusicSnapshot(guildId) };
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
      .setTitle('Pemutar Musik Vienna Bot')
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

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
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
  return [row];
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
