import { useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import type { AutoModConfig, AutoModRuleKey, GuildViennaData, PunishmentType } from '../types';

interface ModerationTabProps {
  guildData: GuildViennaData | null;
  onRefresh: () => Promise<void>;
}

const RULE_INFO: Array<{ key: AutoModRuleKey; title: string; desc: string }> = [
  { key: 'antiSpam', title: 'Anti-Spam', desc: 'Deteksi >4 pesan dalam 5 detik' },
  { key: 'antiLink', title: 'Anti-Link', desc: 'Blokir URL http(s):// atau www.' },
  { key: 'mentionSpam', title: 'Mention Spam', desc: 'Blokir pesan dengan 5+ mention' },
  { key: 'inviteFilter', title: 'Discord Invite', desc: 'Blokir tautan undangan discord.gg' },
];

export function ModerationTab({ guildData, onRefresh }: ModerationTabProps) {
  const [autoMod, setAutoMod] = useState<AutoModConfig | null>(guildData?.autoMod ?? null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    setAutoMod(guildData?.autoMod ?? null);
  }, [guildData]);

  async function saveAutoMod(next: AutoModConfig) {
    setSaving(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/bot/automod', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
      if (res.ok) {
        setFeedback('Pengaturan AutoMod diperbarui.');
        await onRefresh();
      }
    } finally {
      setSaving(false);
    }
  }

  const modCases = guildData?.modCases ?? [];

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-6">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Filter AutoMod &amp; Hukuman Otomatis
            </h2>
            <p className="mt-1 text-sm text-slate-400">
              Otomatis mengecualikan bot, Administrator, Manage Messages, serta role moderator yang diatur via `/set-modrole`.
            </p>
          </div>
          {autoMod && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void saveAutoMod(autoMod)}
              className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-500 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Menyimpan...' : 'Simpan AutoMod'}
            </button>
          )}
        </div>

        {!autoMod ? (
          <p className="mt-4 text-sm text-slate-400">
            Belum ada server terhubung untuk mengonfigurasi AutoMod.
          </p>
        ) : (
          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
            {RULE_INFO.map((rule) => (
              <div
                key={rule.key}
                className="flex items-center justify-between gap-4 rounded-lg border border-slate-800 bg-slate-950/70 p-4"
              >
                <div className="min-w-0">
                  <label className="flex cursor-pointer items-center gap-2.5 text-sm font-semibold text-slate-100">
                    <input
                      type="checkbox"
                      checked={autoMod[rule.key]}
                      onChange={(e) =>
                        setAutoMod({ ...autoMod, [rule.key]: e.target.checked })
                      }
                      className="h-4 w-4 rounded border-slate-700 bg-slate-950 text-indigo-600"
                    />
                    {rule.title}
                  </label>
                  <p className="mt-1 pl-6 text-xs text-slate-400">{rule.desc}</p>
                </div>

                <select
                  value={autoMod.punishments[rule.key]}
                  onChange={(e) =>
                    setAutoMod({
                      ...autoMod,
                      punishments: {
                        ...autoMod.punishments,
                        [rule.key]: e.target.value as PunishmentType,
                      },
                    })
                  }
                  className="shrink-0 rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="warn">Warning</option>
                  <option value="timeout">Timeout 10m</option>
                  <option value="kick">Kick</option>
                  <option value="ban">Ban</option>
                </select>
              </div>
            ))}
          </div>
        )}

        {feedback && <p className="mt-3 text-xs font-medium text-emerald-400">{feedback}</p>}
      </section>

      <section className="rounded-xl border border-slate-800 bg-slate-900/60">
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <h2 className="text-base font-semibold text-slate-100">
            Riwayat Kasus Moderasi
          </h2>
          <span className="font-mono text-xs tabular-nums text-slate-400">
            {modCases.length} kasus
          </span>
        </div>

        {modCases.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-slate-400">
            Belum ada kasus moderasi yang tercatat. Gunakan `/warn`, `/timeout`, `/kick`, atau `/ban` di Discord.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-800 text-xs text-slate-400">
                  <th className="px-6 py-3 font-medium">Kasus</th>
                  <th className="px-6 py-3 font-medium">Tindakan</th>
                  <th className="px-6 py-3 font-medium">Member</th>
                  <th className="px-6 py-3 font-medium">Moderator</th>
                  <th className="px-6 py-3 font-medium">Alasan</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {modCases.slice(0, 25).map((c) => (
                  <tr key={c.caseNumber} className="hover:bg-slate-800/30">
                    <td className="px-6 py-3 font-mono text-xs tabular-nums text-indigo-300">
                      #{c.caseNumber}
                    </td>
                    <td className="px-6 py-3 text-xs font-semibold uppercase text-slate-200">
                      {c.action}
                    </td>
                    <td className="px-6 py-3 text-slate-200">{c.targetTag}</td>
                    <td className="px-6 py-3 text-slate-400">{c.moderatorTag}</td>
                    <td className="px-6 py-3 text-slate-300">{c.reason}</td>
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
