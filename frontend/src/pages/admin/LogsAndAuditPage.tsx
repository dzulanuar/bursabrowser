import { useCallback, useEffect, useState } from 'react';
import { Download, ShieldCheck, ShieldAlert, Search, RefreshCw } from 'lucide-react';
import type {
  AdminAuditLogRow,
  AuditChainVerification,
  AuthLogRow,
  DownloadLogRow,
  FileActivityLogRow,
  SecurityEventRow
} from '@bursabrowser/shared';
import { apiRequest, ApiClientError, formatMalaysiaTime } from '../../api/client';

type LogTab = 'downloads' | 'authentication' | 'file-activity' | 'security-events' | 'audit-trail';

export function LogsAndAuditPage({
  isSuperAdmin,
  canExport
}: {
  isSuperAdmin: boolean;
  canExport: boolean;
}) {
  const [tab, setTab] = useState<LogTab>('downloads');
  const [usernameFilter, setUsernameFilter] = useState('');
  const [ipFilter, setIpFilter] = useState('');
  const [resourceFilter, setResourceFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verification, setVerification] = useState<AuditChainVerification | null>(null);

  const [downloads, setDownloads] = useState<DownloadLogRow[]>([]);
  const [authLogs, setAuthLogs] = useState<AuthLogRow[]>([]);
  const [fileLogs, setFileLogs] = useState<FileActivityLogRow[]>([]);
  const [securityEvents, setSecurityEvents] = useState<SecurityEventRow[]>([]);
  const [auditTrail, setAuditTrail] = useState<AdminAuditLogRow[]>([]);

  const buildQueryString = useCallback(() => {
    const qs = new URLSearchParams({ page: '1', pageSize: '50' });
    if (usernameFilter.trim()) {
      if (tab === 'audit-trail') qs.set('adminUsername', usernameFilter.trim());
      else qs.set('username', usernameFilter.trim());
    }
    if (ipFilter.trim()) qs.set('ipAddress', ipFilter.trim());
    if (resourceFilter.trim()) {
      if (tab === 'downloads') qs.set('fileName', resourceFilter.trim());
      else qs.set('folder', resourceFilter.trim());
    }
    if (statusFilter.trim()) {
      if (tab === 'security-events') qs.set('severity', statusFilter.trim());
      else if (tab === 'authentication') qs.set('eventType', statusFilter.trim());
      else if (tab === 'audit-trail') qs.set('action', statusFilter.trim());
      else qs.set('status', statusFilter.trim());
    }
    return qs.toString();
  }, [tab, usernameFilter, ipFilter, resourceFilter, statusFilter]);

  const fetchTab = useCallback(async () => {
    setLoading(true);
    setError(null);
    const qs = buildQueryString();
    try {
      if (tab === 'downloads') {
        const res = await apiRequest<{ items: DownloadLogRow[] }>(
          `/api/v1/admin/logs/downloads?${qs}`
        );
        setDownloads(res.items);
      } else if (tab === 'authentication') {
        const res = await apiRequest<{ items: AuthLogRow[] }>(
          `/api/v1/admin/logs/authentication?${qs}`
        );
        setAuthLogs(res.items);
      } else if (tab === 'file-activity') {
        const res = await apiRequest<{ items: FileActivityLogRow[] }>(
          `/api/v1/admin/logs/file-activity?${qs}`
        );
        setFileLogs(res.items);
      } else if (tab === 'security-events') {
        const res = await apiRequest<{ items: SecurityEventRow[] }>(
          `/api/v1/admin/logs/security-events?${qs}`
        );
        setSecurityEvents(res.items);
      } else {
        const res = await apiRequest<{ items: AdminAuditLogRow[] }>(
          `/api/v1/admin/logs/audit-trail?${qs}`
        );
        setAuditTrail(res.items);
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to fetch logs.');
    } finally {
      setLoading(false);
    }
  }, [tab, buildQueryString]);

  useEffect(() => {
    void fetchTab();
  }, [fetchTab]);

  const verifyChain = async () => {
    setError(null);
    try {
      const res = await apiRequest<AuditChainVerification>(
        '/api/v1/admin/logs/audit-trail/verify'
      );
      setVerification(res);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Chain verification failed.');
    }
  };

  const exportCsv = () => {
    const qs = new URLSearchParams(buildQueryString());
    qs.delete('page');
    qs.delete('pageSize');
    qs.set('type', tab);
    window.location.assign(`/api/v1/admin/logs/export?${qs.toString()}`);
  };

  const tabs: Array<{ id: LogTab; label: string }> = [
    { id: 'downloads', label: 'Download Activity' },
    { id: 'authentication', label: 'Authentication Logs' },
    { id: 'file-activity', label: 'File Activity' },
    { id: 'security-events', label: 'Security Events' },
    { id: 'audit-trail', label: 'Audit Trail' }
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Logs, Security Events &amp; Audit Trail</h1>
          <p className="text-sm text-slate-500">
            Immutable UTC logs displayed in Asia/Kuala_Lumpur with tamper-evident SHA-256 hash
            verification
          </p>
        </div>

        <div className="flex items-center gap-2">
          {tab === 'audit-trail' && isSuperAdmin && (
            <button
              onClick={() => void verifyChain()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
            >
              <ShieldCheck className="h-4 w-4" /> Verify Hash Chain
            </button>
          )}
          {canExport && (
            <button
              onClick={exportCsv}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800"
            >
              <Download className="h-4 w-4" /> Export CSV
            </button>
          )}
        </div>
      </div>

      {verification && (
        <div
          className={`flex items-center gap-2 rounded-xl border px-4 py-3 text-sm ${
            verification.valid
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-300 bg-rose-50 text-rose-800'
          }`}
        >
          {verification.valid ? (
            <>
              <ShieldCheck className="h-5 w-5" />
              <span>
                <strong>Audit Integrity Verified:</strong> {verification.totalChecked} sequential
                records validated with intact SHA-256 hash chain.
              </span>
            </>
          ) : (
            <>
              <ShieldAlert className="h-5 w-5" />
              <span>
                <strong>Integrity Failure at Seq #{verification.brokenAtSeqNo}:</strong>{' '}
                {verification.reason}
              </span>
            </>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-1.5 border-b border-slate-200 pb-2">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => {
              setTab(t.id);
              setStatusFilter('');
            }}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
              tab === t.id
                ? 'bg-blue-700 text-white'
                : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
          <input
            value={usernameFilter}
            onChange={(e) => setUsernameFilter(e.target.value)}
            placeholder={tab === 'audit-trail' ? 'Acting admin...' : 'Username...'}
            className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs"
          />
        </div>
        <input
          value={resourceFilter}
          onChange={(e) => setResourceFilter(e.target.value)}
          placeholder={tab === 'downloads' ? 'File name...' : 'Folder / resource...'}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
        />
        <input
          value={ipFilter}
          onChange={(e) => setIpFilter(e.target.value)}
          placeholder="Source IP (e.g. 127.0.0.1)"
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
        />
        <input
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          placeholder={
            tab === 'security-events'
              ? 'Severity (low/medium/high/critical)'
              : tab === 'audit-trail'
                ? 'Action (e.g. permissions_modified)'
                : 'Status / event type...'
          }
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
        />
        <button
          onClick={() => void fetchTab()}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className="h-3.5 w-3.5" /> Apply Filters
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700">
          {error}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="overflow-x-auto">
          {loading ? (
            <div className="p-8 text-center text-sm text-slate-400">Loading records...</div>
          ) : tab === 'downloads' ? (
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Time (MYT)</th>
                  <th className="px-4 py-3">User</th>
                  <th className="px-4 py-3">File / Path</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Bytes</th>
                  <th className="px-4 py-3">IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {downloads.map((d) => (
                  <tr key={d.id}>
                    <td className="px-4 py-2.5 text-slate-500">{formatMalaysiaTime(d.eventTime)}</td>
                    <td className="px-4 py-2.5 font-medium">{d.username}</td>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-slate-900">{d.fileName}</div>
                      <div className="font-mono text-[11px] text-slate-500">{d.virtualFilePath}</div>
                    </td>
                    <td className="px-4 py-2.5 capitalize font-semibold">{d.status}</td>
                    <td className="px-4 py-2.5">{d.bytesTransferred.toLocaleString()}</td>
                    <td className="px-4 py-2.5 font-mono">{d.clientIp}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : tab === 'authentication' ? (
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Time (MYT)</th>
                  <th className="px-4 py-3">Event</th>
                  <th className="px-4 py-3">Username</th>
                  <th className="px-4 py-3">Role</th>
                  <th className="px-4 py-3">Source IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {authLogs.map((l) => (
                  <tr key={l.id}>
                    <td className="px-4 py-2.5 text-slate-500">{formatMalaysiaTime(l.eventTime)}</td>
                    <td className="px-4 py-2.5 font-semibold">{l.eventType}</td>
                    <td className="px-4 py-2.5">{l.usernameAttempted}</td>
                    <td className="px-4 py-2.5">{l.roleName ?? '—'}</td>
                    <td className="px-4 py-2.5 font-mono">{l.sourceIp}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : tab === 'file-activity' ? (
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Time (MYT)</th>
                  <th className="px-4 py-3">Activity</th>
                  <th className="px-4 py-3">User</th>
                  <th className="px-4 py-3">Virtual Path / Query</th>
                  <th className="px-4 py-3">Result</th>
                  <th className="px-4 py-3">IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {fileLogs.map((f) => (
                  <tr key={f.id}>
                    <td className="px-4 py-2.5 text-slate-500">{formatMalaysiaTime(f.eventTime)}</td>
                    <td className="px-4 py-2.5 font-semibold">{f.activityType}</td>
                    <td className="px-4 py-2.5">{f.username}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-600">
                      {f.virtualPath ?? f.searchQuery ?? '—'}
                    </td>
                    <td className="px-4 py-2.5 capitalize">{f.result}</td>
                    <td className="px-4 py-2.5 font-mono">{f.sourceIp}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : tab === 'security-events' ? (
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Time (MYT)</th>
                  <th className="px-4 py-3">Severity</th>
                  <th className="px-4 py-3">Event Type</th>
                  <th className="px-4 py-3">User</th>
                  <th className="px-4 py-3">Target</th>
                  <th className="px-4 py-3">IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {securityEvents.map((s) => (
                  <tr key={s.id}>
                    <td className="px-4 py-2.5 text-slate-500">{formatMalaysiaTime(s.eventTime)}</td>
                    <td className="px-4 py-2.5 uppercase font-bold text-rose-700">{s.severity}</td>
                    <td className="px-4 py-2.5 font-semibold">{s.eventType}</td>
                    <td className="px-4 py-2.5">{s.username ?? '—'}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-600">
                      {s.targetResource ?? '—'}
                    </td>
                    <td className="px-4 py-2.5 font-mono">{s.sourceIp}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Seq</th>
                  <th className="px-4 py-3">Time (MYT)</th>
                  <th className="px-4 py-3">Admin</th>
                  <th className="px-4 py-3">Action</th>
                  <th className="px-4 py-3">Resource</th>
                  <th className="px-4 py-3">Changes</th>
                  <th className="px-4 py-3">Hash</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {auditTrail.map((a) => (
                  <tr key={a.seqNo}>
                    <td className="px-4 py-2.5 font-mono text-slate-500">#{a.seqNo}</td>
                    <td className="px-4 py-2.5 text-slate-500">{formatMalaysiaTime(a.eventTime)}</td>
                    <td className="px-4 py-2.5 font-medium">
                      {a.actingUsername} ({a.actingRole})
                    </td>
                    <td className="px-4 py-2.5 font-semibold">{a.action}</td>
                    <td className="px-4 py-2.5">{a.affectedResource}</td>
                    <td className="px-4 py-2.5 max-w-xs truncate font-mono text-[11px] text-slate-500">
                      {JSON.stringify({ prev: a.previousValue, next: a.newValue })}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-slate-400">
                      {a.recordHash.slice(0, 12)}…
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
