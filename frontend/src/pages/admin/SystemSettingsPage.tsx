import { useEffect, useState, type FormEvent } from 'react';
import { Save } from 'lucide-react';
import type { SystemSettingRow } from '@bursabrowser/shared';
import { apiRequest, ApiClientError, formatMalaysiaTime } from '../../api/client';

export function SystemSettingsPage() {
  const [settings, setSettings] = useState<SystemSettingRow[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const res = await apiRequest<{ settings: SystemSettingRow[] }>('/api/v1/admin/settings');
      setSettings(res.settings);
      const nextDrafts: Record<string, string> = {};
      for (const s of res.settings) {
        nextDrafts[s.key] = typeof s.value === 'string' ? s.value : JSON.stringify(s.value);
      }
      setDrafts(nextDrafts);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to load settings.');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSavedMsg(null);
    const payload: Record<string, unknown> = {};
    for (const row of settings) {
      const raw = drafts[row.key] ?? '';
      if (row.key === 'display_timezone') {
        payload[row.key] = raw;
      } else {
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          setError(`Setting "${row.key}" must be a valid number.`);
          return;
        }
        payload[row.key] = num;
      }
    }

    try {
      const res = await apiRequest<{ settings: SystemSettingRow[] }>('/api/v1/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings: payload })
      });
      setSettings(res.settings);
      setSavedMsg('System settings updated and recorded in the audit trail.');
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to save settings.');
    }
  };

  return (
    <div className="space-y-5 max-w-4xl">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">System &amp; Security Settings</h1>
        <p className="text-sm text-slate-500">
          Super Administrator security policies, session lifetimes, and file-settle thresholds
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
          {error}
        </div>
      )}
      {savedMsg && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-700">
          {savedMsg}
        </div>
      )}

      <form
        onSubmit={handleSave}
        className="rounded-xl border border-slate-200 bg-white divide-y divide-slate-100 shadow-sm"
      >
        {settings.map((s) => (
          <div key={s.key} className="flex flex-wrap items-center justify-between gap-4 p-4">
            <div className="max-w-lg">
              <div className="font-mono text-xs font-bold text-slate-800">{s.key}</div>
              <div className="text-xs text-slate-500">{s.description}</div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                Updated (MYT): {formatMalaysiaTime(s.updatedAt)}
              </div>
            </div>
            {s.key === 'display_timezone' ? (
              <select
                value={drafts[s.key] ?? 'Asia/Kuala_Lumpur'}
                onChange={(e) => setDrafts((d) => ({ ...d, [s.key]: e.target.value }))}
                className="w-48 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
              >
                <option value="Asia/Kuala_Lumpur">Asia/Kuala_Lumpur</option>
                <option value="UTC">UTC</option>
              </select>
            ) : (
              <input
                type="number"
                value={drafts[s.key] ?? ''}
                onChange={(e) => setDrafts((d) => ({ ...d, [s.key]: e.target.value }))}
                className="w-48 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-mono"
              />
            )}
          </div>
        ))}

        <div className="flex justify-end bg-slate-50 px-4 py-3">
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800"
          >
            <Save className="h-4 w-4" /> Save Policy Changes
          </button>
        </div>
      </form>
    </div>
  );
}
