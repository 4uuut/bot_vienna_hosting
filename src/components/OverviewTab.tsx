import { useState } from 'react';
import type { FormEvent } from 'react';
import { ExternalLink, Play, ShieldAlert, Terminal } from 'lucide-react';
import type { ActivityLogEntry, BotSettings, BotStatusSnapshot } from '../types';

interface OverviewTabProps {
  status: BotStatusSnapshot;
  settings: BotSettings;
  logs: ActivityLogEntry[];
  onReconnect: () => void;
  reconnecting: boolean;
}

function formatUptime(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) return `${days}h ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function getStateLabel(state: BotStatusSnapshot['state']): {
  label: string;
  colorClass: string;
} {
  switch (state) {
    case 'online':
      return { label: 'Online 24/7', colorClass: 'text-emerald-400' };
    case 'connecting':
      return { label: 'Menghubungkan', colorClass: 'text-amber-400' };
    case 'missing_token':
      return { label: 'Token Belum Diatur', colorClass: 'text-amber-400' };
    case 'auth_error':
      return { label: 'Token Ditolak', colorClass: 'text-rose-400' };
    case 'disconnected':
    default:
      return { label: 'Terputus', colorClass: 'text-rose-400' };
  }
}

export function OverviewTab({
  status,
  settings,
  logs,
  onReconnect,
  reconnecting,
}: OverviewTabProps) {
  const [simInput, setSimInput] = useState(`${settings.prefix}halo`);
  const [simLoading, setSimLoading] = useState(false);
  const [simResult, setSimResult] = useState<{
    matched: boolean;
    source: string | null;
    reply: string;
    isEmbed: boolean;
  } | null>(null);

  const stateMeta = getStateLabel(status.state);

  async function handleSimulate(e: FormEvent) {
    e.preventDefault();
    if (!simInput.trim()) return;
    setSimLoading(true);
    try {
      const res = await fetch('/api/bot/test-command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: simInput }),
      });
      const data = await res.json();
      setSimResult(data);
    } finally {
      setSimLoading(false);
    }
  }

  return (
    <div className="space-y-8">
      {(status.state === 'missing_token' ||
        status.state === 'auth_error' ||
        status.privilegedIntentsFallback) && (
        <section className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-5">
          <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
            <div className="flex items-start gap-3">
              <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-sm">
                <h2 className="font-semibold text-slate-100">
                  {status.state === 'auth_error'
                    ? 'Token Bot Ditolak Discord Gateway'
                    : status.state === 'missing_token'
                      ? 'Aktifkan Koneksi Bot Discord via Secrets'
                      : 'Mode Slash Command Aktif (Privileged Intents Nonaktif)'}
                </h2>
                {status.errorMessage && (
                  <p className="text-slate-300 leading-relaxed">{status.errorMessage}</p>
                )}
                <ol className="list-decimal space-y-1 pl-4 text-slate-300">
                  <li>
                    Buka{' '}
                    <a
                      href="https://discord.com/developers/applications"
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 font-medium text-indigo-400 underline underline-offset-4 hover:text-indigo-300"
                    >
                      Discord Developer Portal
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>{' '}
                    lalu pilih menu <strong>Bot</strong> → <strong>Reset Token</strong> (penting jika token pernah terlihat di chat).
                  </li>
                  <li>
                    Aktifkan <strong>Server Members Intent</strong>, <strong>Guild Invites</strong>, dan <strong>Message Content Intent</strong> di halaman Bot tersebut agar welcome, inviter, AutoMod, dan prefix command berjalan penuh.
                  </li>
                  <li>
                    Simpan token baru ke variabel lingkungan <code className="rounded bg-slate-900 px-1.5 py-0.5 text-xs text-indigo-300">DISCORD_BOT_TOKEN</code> pada panel <strong>Settings → Secrets</strong>, lalu klik <strong>Reconnect Bot</strong>.
                  </li>
                </ol>
              </div>
            </div>
            <button
              type="button"
              onClick={onReconnect}
              disabled={reconnecting}
              className="shrink-0 whitespace-nowrap rounded-lg bg-amber-500/20 px-4 py-2 text-xs font-semibold text-amber-200 transition-colors hover:bg-amber-500/30 disabled:opacity-50"
            >
              {reconnecting ? 'Menyambungkan...' : 'Coba Sambungkan'}
            </button>
          </div>
        </section>
      )}

      <section className="grid grid-cols-1 divide-y divide-slate-800 rounded-xl border border-slate-800 bg-slate-900/60 sm:grid-cols-2 sm:divide-y-0 sm:divide-x lg:grid-cols-4">
        <div className="p-5">
          <p className="text-xs font-medium text-slate-400">Status Gateway</p>
          <p className={`mt-2 text-lg font-semibold ${stateMeta.colorClass}`}>
            {stateMeta.label}
          </p>
          <p className="mt-1 truncate text-xs text-slate-400">
            {status.botTag ? status.botTag : 'Menunggu autentikasi bot'}
          </p>
        </div>

        <div className="p-5">
          <p className="text-xs font-medium text-slate-400">Uptime Server</p>
          <p className="mt-2 font-mono text-lg font-semibold tabular-nums text-slate-100">
            {formatUptime(status.uptimeMs)}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Auto-reconnect aktif · Keep-alive {settings.autoKeepAlivePing ? 'on' : 'off'}
          </p>
        </div>

        <div className="p-5">
          <p className="text-xs font-medium text-slate-400">Latensi WebSocket</p>
          <p className="mt-2 font-mono text-lg font-semibold tabular-nums text-slate-100">
            {status.pingMs !== null ? `${status.pingMs} ms` : '—'}
          </p>
          <p className="mt-1 text-xs text-slate-400 tabular-nums">
            {status.slashCommandsRegistered} slash command tersinkron
          </p>
        </div>

        <div className="p-5">
          <p className="text-xs font-medium text-slate-400">Jangkauan Server</p>
          <p className="mt-2 font-mono text-lg font-semibold tabular-nums text-slate-100">
            {status.guildCount} Server
          </p>
          <p className="mt-1 text-xs text-slate-400 tabular-nums">
            {status.memberCount.toLocaleString('id-ID')} total member
          </p>
        </div>
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-6 lg:col-span-7">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Slash Commands Vienna Bot
            </h2>
            <p className="mt-1 text-sm text-slate-400">
              Otomatis didaftarkan ke Discord begitu bot berhasil terhubung.
            </p>
            <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {[
                { cmd: '/set ticket & /qrist', desc: 'Panel tiket Buy/Report/Ask & invoice QRIS' },
                { cmd: '/acc payment & /edit-pesan', desc: 'Approval transaksi & template Purchase Log' },
                { cmd: '/set verify & /reset verif', desc: 'Verifikasi nama server & cooldown 30 hari' },
                { cmd: '/set welcome & /inviter', desc: 'Banner Canvas avatar & pelacak undangan' },
                { cmd: '/pricelist & /announcement', desc: 'Pratinjau kartu dengan Pinterest oEmbed' },
                { cmd: '/warn /timeout /hapus', desc: 'Moderasi, AutoMod, & purge pesan (!hapus)' },
              ].map((item) => (
                <div
                  key={item.cmd}
                  className="flex items-baseline justify-between gap-3 rounded-lg border border-slate-800/80 bg-slate-950/60 px-3.5 py-2.5"
                >
                  <code className="shrink-0 text-xs font-medium text-indigo-300">{item.cmd}</code>
                  <span className="truncate text-xs text-slate-400">{item.desc}</span>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-6 lg:col-span-5">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-indigo-400" />
            <h2 className="text-base font-semibold text-slate-100">
              Simulator Perintah
            </h2>
          </div>
          <p className="mt-1 text-sm text-slate-400">
            Uji custom command atau aturan auto-reply langsung sebelum dicoba di server Discord.
          </p>

          <form onSubmit={handleSimulate} className="mt-4 flex gap-2">
            <input
              type="text"
              value={simInput}
              onChange={(e) => setSimInput(e.target.value)}
              placeholder={`Contoh: ${settings.prefix}halo atau bot aktif`}
              className="min-w-0 flex-1 rounded-lg border border-slate-800 bg-slate-950 px-3.5 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={simLoading}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-500 disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              Uji
            </button>
          </form>

          <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950 p-4">
            {simResult ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>
                    {simResult.matched
                      ? simResult.source === 'auto_responder'
                        ? 'Cocok dengan Auto-Reply'
                        : simResult.source === 'builtin'
                          ? 'Cocok dengan Command Bawaan'
                          : 'Cocok dengan Custom Command'
                      : 'Tidak ada kecocokan'}
                  </span>
                  <span>{simResult.isEmbed ? 'Format Embed' : 'Teks Biasa'}</span>
                </div>
                <p className="whitespace-pre-wrap text-sm text-slate-200 leading-relaxed">
                  {simResult.reply}
                </p>
              </div>
            ) : (
              <p className="text-xs text-slate-500">
                Masukkan pesan seperti <code className="text-slate-300">{settings.prefix}halo</code> lalu tekan Uji untuk melihat respons bot.
              </p>
            )}
          </div>

          {status.guilds.length > 0 && (
            <div className="mt-5 border-t border-slate-800 pt-4">
              <h3 className="text-xs font-semibold text-slate-300">Server Terhubung</h3>
              <ul className="mt-2.5 divide-y divide-slate-800/70">
                {status.guilds.map((g) => (
                  <li key={g.id} className="flex items-center justify-between py-2 text-xs">
                    <span className="truncate font-medium text-slate-200">{g.name}</span>
                    <span className="shrink-0 font-mono tabular-nums text-slate-400">
                      {g.memberCount} member · {g.channels.length} channel
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>

      <section className="rounded-xl border border-slate-800 bg-slate-900/60">
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <h2 className="text-base font-semibold text-slate-100">
            Catatan Aktivitas Bot
          </h2>
          <span className="font-mono text-xs tabular-nums text-slate-400">
            {logs.length} entri terbaru
          </span>
        </div>

        {logs.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-slate-400">
            Belum ada aktivitas yang tercatat pada sesi ini.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-800 text-xs text-slate-400">
                  <th className="px-6 py-3 font-medium">Waktu</th>
                  <th className="px-6 py-3 font-medium">Kategori</th>
                  <th className="px-6 py-3 font-medium">Aktivitas</th>
                  <th className="px-6 py-3 font-medium">Keterangan</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {logs.slice(0, 15).map((entry) => (
                  <tr key={entry.id} className="transition-colors hover:bg-slate-800/30">
                    <td className="whitespace-nowrap px-6 py-3 font-mono text-xs tabular-nums text-slate-400">
                      {formatClock(entry.timestamp)}
                    </td>
                    <td className="whitespace-nowrap px-6 py-3 text-xs font-medium text-slate-300">
                      {entry.type === 'error' ? (
                        <span className="text-rose-400">Error</span>
                      ) : entry.type === 'slash' ? (
                        <span className="text-indigo-300">Slash</span>
                      ) : entry.type === 'command' ? (
                        <span className="text-sky-300">Prefix</span>
                      ) : entry.type === 'auto_reply' ? (
                        <span className="text-emerald-300">Auto-Reply</span>
                      ) : entry.type === 'welcome' ? (
                        <span className="text-amber-300">Welcome</span>
                      ) : entry.type === 'ticket' ? (
                        <span className="text-indigo-300">Tiket</span>
                      ) : entry.type === 'payment' ? (
                        <span className="text-emerald-400">QRIS</span>
                      ) : entry.type === 'verify' ? (
                        <span className="text-sky-300">Verifikasi</span>
                      ) : entry.type === 'mod' ? (
                        <span className="text-amber-400">Moderasi</span>
                      ) : entry.type === 'music' ? (
                        <span className="text-fuchsia-300">Musik</span>
                      ) : (
                        <span className="text-slate-300">Sistem</span>
                      )}
                    </td>
                    <td className="px-6 py-3 font-medium text-slate-200">{entry.summary}</td>
                    <td className="px-6 py-3 text-slate-400">{entry.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
