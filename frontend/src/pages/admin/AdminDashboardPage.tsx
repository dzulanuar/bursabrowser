import { useEffect, useState } from 'react';
import { Users, ShieldAlert, FolderTree, HardDrive, Download } from 'lucide-react';
import type { DashboardSummary } from '@bursabrowser/shared';
import { apiRequest, formatMalaysiaTime } from '../../api/client';

function formatStorage(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]}`;
}

export function AdminDashboardPage() {
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiRequest<DashboardSummary>('/api/v1/admin/dashboard/summary')
      .then(setSummary)
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load dashboard.'));
  }, []);

  if (error) {
    return (
      <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">
        {error}
      </div>
    );
  }

  if (!summary) {
    return <div className="text-sm text-slate-500">Loading dashboard metrics...</div>;
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Operations Dashboard</h1>
        <p className="text-sm text-slate-500">
          Real-time client accounts, repository storage, downloads, and security overview
          (Asia/Kuala_Lumpur)
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          icon={<Users className="h-5 w-5 text-blue-600" />}
          label="Clients"
          value={summary.clients.total}
          sub={`${summary.clients.active} active · ${summary.clients.suspended} suspended · ${summary.clients.locked} locked`}
        />
        <MetricCard
          icon={<FolderTree className="h-5 w-5 text-emerald-600" />}
          label="Assigned Folders"
          value={summary.folders.assignedRoots + summary.folders.assignedSubfolders}
          sub={`${summary.folders.assignedRoots} roots · ${summary.folders.assignedSubfolders} subfolders`}
        />
        <MetricCard
          icon={<HardDrive className="h-5 w-5 text-indigo-600" />}
          label="Repository Storage"
          value={formatStorage(summary.folders.totalStorageBytes)}
          sub={`${summary.folders.totalFiles.toLocaleString()} files across ${summary.folders.totalRegistered} folders`}
        />
        <MetricCard
          icon={<ShieldAlert className="h-5 w-5 text-rose-600" />}
          label="Security & Failed Logins"
          value={summary.failedLogins24h}
          sub={`Failed logins (24h) · ${summary.recentSecurityEvents.length} recent alerts`}
        />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-base font-semibold text-slate-900">Recent Downloads</h2>
            <Download className="h-4 w-4 text-slate-400" />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="py-2">Time (MYT)</th>
                  <th className="py-2">User</th>
                  <th className="py-2">File</th>
                  <th className="py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {summary.recentDownloads.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-4 text-center text-slate-400">
                      No download activity yet.
                    </td>
                  </tr>
                ) : (
                  summary.recentDownloads.map((d) => (
                    <tr key={d.id}>
                      <td className="py-2 text-slate-500">{formatMalaysiaTime(d.eventTime)}</td>
                      <td className="py-2 font-medium text-slate-800">{d.username}</td>
                      <td className="py-2 text-slate-700">{d.fileName}</td>
                      <td className="py-2 capitalize font-medium">{d.status}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="mb-3 text-base font-semibold text-slate-900">Recent Logins</h2>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="py-2">Time (MYT)</th>
                  <th className="py-2">User</th>
                  <th className="py-2">Event</th>
                  <th className="py-2">IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {summary.recentLogins.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-4 text-center text-slate-400">
                      No authentication events yet.
                    </td>
                  </tr>
                ) : (
                  summary.recentLogins.map((l) => (
                    <tr key={l.id}>
                      <td className="py-2 text-slate-500">{formatMalaysiaTime(l.eventTime)}</td>
                      <td className="py-2 font-medium text-slate-800">{l.usernameAttempted}</td>
                      <td className="py-2">{l.eventType}</td>
                      <td className="py-2 font-mono text-slate-600">{l.sourceIp}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="mb-3 text-base font-semibold text-slate-900">
            Recent Administrative Actions
          </h2>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="py-2">#</th>
                  <th className="py-2">Admin</th>
                  <th className="py-2">Action</th>
                  <th className="py-2">Resource</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {summary.recentAdminActions.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-4 text-center text-slate-400">
                      No administrative audit entries yet.
                    </td>
                  </tr>
                ) : (
                  summary.recentAdminActions.map((a) => (
                    <tr key={a.seqNo}>
                      <td className="py-2 font-mono text-slate-500">{a.seqNo}</td>
                      <td className="py-2 font-medium text-slate-800">{a.actingUsername}</td>
                      <td className="py-2">{a.action}</td>
                      <td className="py-2 text-slate-600">{a.affectedResource}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="mb-3 text-base font-semibold text-slate-900">Recent Security Alerts</h2>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="py-2">Time (MYT)</th>
                  <th className="py-2">Severity</th>
                  <th className="py-2">Event</th>
                  <th className="py-2">IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {summary.recentSecurityEvents.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-4 text-center text-slate-400">
                      No security events recorded.
                    </td>
                  </tr>
                ) : (
                  summary.recentSecurityEvents.map((s) => (
                    <tr key={s.id}>
                      <td className="py-2 text-slate-500">{formatMalaysiaTime(s.eventTime)}</td>
                      <td className="py-2 uppercase font-bold text-rose-700">{s.severity}</td>
                      <td className="py-2">{s.eventType}</td>
                      <td className="py-2 font-mono text-slate-600">{s.sourceIp}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}

function MetricCard({
  icon,
  label,
  value,
  sub
}: {
  icon: React.ReactNode;
  label: string;
  value: number | string;
  sub: string;
}) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium uppercase tracking-wider text-slate-500">
          {label}
        </span>
        {icon}
      </div>
      <div className="mt-2 text-2xl font-bold text-slate-900">{value}</div>
      <div className="mt-1 text-xs text-slate-500">{sub}</div>
    </div>
  );
}
