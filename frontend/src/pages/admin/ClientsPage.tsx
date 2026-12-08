import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Plus,
  Search,
  RefreshCw,
  KeyRound,
  Ban,
  CheckCircle,
  Unlock,
  Trash2,
  LogOut,
  FolderTree,
  Folder,
  X
} from 'lucide-react';
import type {
  AccountStatus,
  ClientDetail,
  ClientListItem
} from '@bursabrowser/shared';
import { apiRequest, ApiClientError, formatMalaysiaTime } from '../../api/client';
import { StatusBadge } from '../../components/StatusBadge';
import { ClientFolderPermissionsEditor } from './ClientFolderPermissionsEditor';

export function ClientsPage({
  canDelete,
  canAssignFolders = true
}: {
  canDelete: boolean;
  canAssignFolders?: boolean;
}) {
  const [clients, setClients] = useState<ClientListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ClientDetail | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [assignFoldersClient, setAssignFoldersClient] = useState<ClientDetail | null>(null);

  const fetchClients = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ page: '1', pageSize: '50' });
      if (search.trim()) qs.set('search', search.trim());
      if (statusFilter) qs.set('status', statusFilter);
      const res = await apiRequest<{ items: ClientListItem[]; total: number }>(
        `/api/v1/admin/clients?${qs.toString()}`
      );
      setClients(res.items);
      setTotal(res.total);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to load clients.');
    } finally {
      setLoading(false);
    }
  }, [search, statusFilter]);

  useEffect(() => {
    void fetchClients();
  }, [fetchClients]);

  const openDetail = async (id: string) => {
    try {
      const res = await apiRequest<{ client: ClientDetail }>(`/api/v1/admin/clients/${id}`);
      setSelected(res.client);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to load client details.');
    }
  };

  const changeStatus = async (id: string, status: AccountStatus, isUnlock = false) => {
    const confirmMessage = isUnlock
      ? 'Unlock this client account and restore active access?'
      : `Change client status to "${status}"?`;
    if (!window.confirm(confirmMessage)) return;
    try {
      const res = await apiRequest<{ client: ClientDetail }>(`/api/v1/admin/clients/${id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status })
      });
      setSelected(res.client);
      await fetchClients();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Status update failed.');
    }
  };

  const revokeSessions = async (id: string) => {
    try {
      await apiRequest(`/api/v1/admin/clients/${id}/revoke-sessions`, {
        method: 'POST',
        body: JSON.stringify({})
      });
      await openDetail(id);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Session revocation failed.');
    }
  };

  const deleteClient = async (id: string, companyName: string) => {
    if (
      !window.confirm(
        `Soft-delete client "${companyName}"? Active access and sessions will be revoked while historical audit records remain intact.`
      )
    ) {
      return;
    }
    try {
      await apiRequest(`/api/v1/admin/clients/${id}`, { method: 'DELETE' });
      setSelected(null);
      await fetchClients();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Delete failed.');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Client Management</h1>
          <p className="text-sm text-slate-500">{total} registered client organization(s)</p>
        </div>
        <button
          onClick={() => setShowCreate(true)}
          className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800"
        >
          <Plus className="h-4 w-4" />
          Register Client
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
          {error}
        </div>
      )}

      <div className="flex flex-wrap gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search company, code, username, or email..."
            className="w-full rounded-lg border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
        >
          <option value="">All Statuses</option>
          <option value="active">Active</option>
          <option value="suspended">Suspended</option>
          <option value="disabled">Disabled</option>
          <option value="locked">Locked</option>
        </select>
        <button
          onClick={() => void fetchClients()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className="h-4 w-4" />
          Refresh
        </button>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        <div className="lg:col-span-2 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Company</th>
                  <th className="px-4 py-3">Username</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Folders</th>
                  <th className="px-4 py-3">Last Login (MYT)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                      Loading clients...
                    </td>
                  </tr>
                ) : clients.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                      No clients match your filter.
                    </td>
                  </tr>
                ) : (
                  clients.map((c) => (
                    <tr
                      key={c.id}
                      onClick={() => void openDetail(c.id)}
                      className={`cursor-pointer transition hover:bg-blue-50/50 ${
                        selected?.id === c.id ? 'bg-blue-50' : ''
                      }`}
                    >
                      <td className="px-4 py-3">
                        <div className="font-semibold text-slate-900">{c.companyName}</div>
                        <div className="text-xs text-slate-500">{c.clientCode}</div>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-700">{c.username}</td>
                      <td className="px-4 py-3">
                        <StatusBadge status={c.status} />
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600">
                        {c.assignedRootCount} root · {c.assignedSubfolderCount} sub
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-500">
                        {formatMalaysiaTime(c.lastLoginAt)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          {!selected ? (
            <div className="py-12 text-center text-sm text-slate-400">
              Select a client row to inspect details and manage access.
            </div>
          ) : (
            <ClientDetailPanel
              client={selected}
              canDelete={canDelete}
              canAssignFolders={canAssignFolders}
              onAssignFolders={() => setAssignFoldersClient(selected)}
              onStatusChange={(status) =>
                void changeStatus(selected.id, status, selected.status === 'locked' && status === 'active')
              }
              onRevokeSessions={() => void revokeSessions(selected.id)}
              onDelete={() => void deleteClient(selected.id, selected.companyName)}
              onUpdated={() => {
                void openDetail(selected.id);
                void fetchClients();
              }}
            />
          )}
        </div>
      </div>

      {showCreate && (
        <CreateClientModal
          onClose={() => setShowCreate(false)}
          onCreated={() => {
            setShowCreate(false);
            void fetchClients();
          }}
        />
      )}

      {assignFoldersClient && (
        <AssignFoldersModal
          client={assignFoldersClient}
          onClose={() => setAssignFoldersClient(null)}
          onApplied={() => {
            void openDetail(assignFoldersClient.id);
            void fetchClients();
          }}
        />
      )}
    </div>
  );
}

function ClientDetailPanel({
  client,
  canDelete,
  canAssignFolders,
  onAssignFolders,
  onStatusChange,
  onRevokeSessions,
  onDelete,
  onUpdated
}: {
  client: ClientDetail;
  canDelete: boolean;
  canAssignFolders: boolean;
  onAssignFolders: () => void;
  onStatusChange: (status: AccountStatus) => void;
  onRevokeSessions: () => void;
  onDelete: () => void;
  onUpdated: () => void;
}) {
  const [newPassword, setNewPassword] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const handleResetPw = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      await apiRequest(`/api/v1/admin/clients/${client.id}/reset-password`, {
        method: 'POST',
        body: JSON.stringify({ newPassword, mustChangePassword: true, revokeSessions: true })
      });
      setNewPassword('');
      setMsg('Password reset and sessions revoked.');
      onUpdated();
    } catch (err) {
      setMsg(err instanceof ApiClientError ? err.message : 'Reset failed.');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-lg font-bold text-slate-900">{client.companyName}</h3>
          <p className="text-xs text-slate-500">
            {client.clientCode} · @{client.username}
          </p>
        </div>
        <StatusBadge status={client.status} />
      </div>

      <dl className="space-y-1.5 text-xs">
        <div className="flex justify-between">
          <dt className="text-slate-500">Contact</dt>
          <dd className="font-medium text-slate-800">{client.contactPerson}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-slate-500">Email</dt>
          <dd className="text-slate-800">{client.email}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-slate-500">Active Sessions</dt>
          <dd className="font-semibold text-slate-800">{client.activeSessionCount}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-slate-500">Created (MYT)</dt>
          <dd className="text-slate-600">{formatMalaysiaTime(client.createdAt)}</dd>
        </div>
      </dl>

      {client.remarks && (
        <div className="rounded-lg bg-slate-50 p-2.5 text-xs text-slate-600">{client.remarks}</div>
      )}

      {client.status === 'locked' && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          <div className="font-semibold">Client Account Locked</div>
          <div>
            {client.lockedUntil
              ? `Temporarily locked until ${formatMalaysiaTime(client.lockedUntil)} MYT`
              : 'Locked by administrator'}
            {client.failedLoginAttempts > 0
              ? ` · ${client.failedLoginAttempts} failed attempt(s)`
              : ''}
          </div>
        </div>
      )}

      <div className="flex flex-wrap gap-2 pt-1">
        {canAssignFolders && (
          <button
            onClick={onAssignFolders}
            className="inline-flex items-center gap-1 rounded-md bg-blue-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-blue-800"
          >
            <FolderTree className="h-3.5 w-3.5" /> Assign Folders
          </button>
        )}
        {client.status !== 'active' && (
          <button
            onClick={() => onStatusChange('active')}
            className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
          >
            {client.status === 'locked' ? (
              <>
                <Unlock className="h-3.5 w-3.5" /> Unlock
              </>
            ) : (
              <>
                <CheckCircle className="h-3.5 w-3.5" /> Activate
              </>
            )}
          </button>
        )}
        {client.status === 'active' && (
          <button
            onClick={() => onStatusChange('suspended')}
            className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-amber-700"
          >
            <Ban className="h-3.5 w-3.5" /> Suspend
          </button>
        )}
        {client.status !== 'disabled' && (
          <button
            onClick={() => onStatusChange('disabled')}
            className="inline-flex items-center gap-1 rounded-md bg-slate-700 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
          >
            Disable
          </button>
        )}
        <button
          onClick={onRevokeSessions}
          className="inline-flex items-center gap-1 rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
        >
          <LogOut className="h-3.5 w-3.5" /> Revoke Sessions
        </button>
        {canDelete && (
          <button
            onClick={onDelete}
            className="inline-flex items-center gap-1 rounded-md border border-rose-200 px-2.5 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50"
          >
            <Trash2 className="h-3.5 w-3.5" /> Delete
          </button>
        )}
      </div>

      <div className="border-t border-slate-200 pt-3 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-slate-700">Assigned Folders</span>
          <span className="text-[11px] text-slate-500">
            {client.assignedRootCount} root · {client.assignedSubfolderCount} sub
          </span>
        </div>
        {client.assignments.length === 0 ? (
          <p className="text-xs text-slate-400">No folders assigned yet.</p>
        ) : (
          <div className="max-h-40 overflow-y-auto divide-y divide-slate-100 rounded-lg border border-slate-200 bg-slate-50/70">
            {client.assignments.map((a) => (
              <div key={a.assignmentId} className="flex items-start gap-2 px-2.5 py-1.5 text-xs">
                <Folder className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-600" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono font-medium text-slate-800">
                      /{a.virtualMountName}
                    </span>
                    <span className="shrink-0 rounded bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-600 ring-1 ring-slate-200">
                      {a.assignmentScope === 'folder_only' ? 'Folder Only' : 'Recursive'}
                    </span>
                  </div>
                  <div className="truncate font-mono text-[11px] text-slate-500">
                    {a.repoRelPath}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <form onSubmit={handleResetPw} className="border-t border-slate-200 pt-3 space-y-2">
        <label className="block text-xs font-semibold text-slate-700">
          Force Password Reset (min 12 chars)
        </label>
        <div className="flex gap-2">
          <input
            type="password"
            required
            minLength={12}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="Temporary password"
            className="flex-1 rounded-md border border-slate-300 px-2.5 py-1.5 text-xs"
          />
          <button
            type="submit"
            className="inline-flex items-center gap-1 rounded-md bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-800"
          >
            <KeyRound className="h-3.5 w-3.5" /> Reset
          </button>
        </div>
        {msg && <p className="text-xs text-blue-700">{msg}</p>}
      </form>
    </div>
  );
}

function CreateClientModal({
  onClose,
  onCreated
}: {
  onClose: () => void;
  onCreated: () => void;
}) {
  const [companyName, setCompanyName] = useState('');
  const [contactPerson, setContactPerson] = useState('');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [mustChangePassword, setMustChangePassword] = useState(true);
  const [remarks, setRemarks] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await apiRequest('/api/v1/admin/clients', {
        method: 'POST',
        body: JSON.stringify({
          companyName,
          contactPerson,
          email,
          username,
          password,
          mustChangePassword,
          remarks: remarks || null
        })
      });
      onCreated();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to register client.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 px-4">
      <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
        <h2 className="text-lg font-bold text-slate-900">Register New Client</h2>
        {error && (
          <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {error}
          </div>
        )}
        <form onSubmit={handleSubmit} className="mt-4 space-y-3 text-sm">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Company Name</label>
              <input
                required
                value={companyName}
                onChange={(e) => setCompanyName(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">
                Contact Person
              </label>
              <input
                required
                value={contactPerson}
                onChange={(e) => setContactPerson(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Email</label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Username</label>
              <input
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">
              Initial Password (min 12 chars)
            </label>
            <input
              type="password"
              required
              minLength={12}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">Remarks</label>
            <input
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-700">
            <input
              type="checkbox"
              checked={mustChangePassword}
              onChange={(e) => setMustChangePassword(e.target.checked)}
            />
            Require password change on first login
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium text-slate-700"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-60"
            >
              {saving ? 'Registering...' : 'Create Client'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function AssignFoldersModal({
  client,
  onClose,
  onApplied
}: {
  client: ClientDetail;
  onClose: () => void;
  onApplied: () => void;
}) {
  const [reloadSignal, setReloadSignal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [confirmDiscardAction, setConfirmDiscardAction] = useState<'close' | 'refresh' | null>(
    null
  );

  const requestClose = () => {
    if (pendingCount > 0) {
      setConfirmDiscardAction('close');
      return;
    }
    onClose();
  };

  const requestRefresh = () => {
    if (pendingCount > 0) {
      setConfirmDiscardAction('refresh');
      return;
    }
    setReloadSignal((s) => s + 1);
  };

  const confirmDiscard = () => {
    const action = confirmDiscardAction;
    setConfirmDiscardAction(null);
    if (action === 'close') {
      onClose();
    } else if (action === 'refresh') {
      setReloadSignal((s) => s + 1);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="relative flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-slate-50 shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-50 text-blue-700">
              <FolderTree className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900">
                Assign Folders — {client.companyName}
              </h2>
              <p className="text-xs text-slate-500">
                {client.clientCode} · @{client.username}
              </p>
            </div>
            <StatusBadge status={client.status} />
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={requestRefresh}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Sync &amp; Refresh
            </button>
            <button
              type="button"
              onClick={requestClose}
              aria-label="Close assign folders modal"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <X className="h-3.5 w-3.5" /> Close
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          <ClientFolderPermissionsEditor
            client={client}
            reloadSignal={reloadSignal}
            showClientIdentity={false}
            onLoadingChange={setLoading}
            onPendingCountChange={setPendingCount}
            onApplied={onApplied}
          />
        </div>

        {confirmDiscardAction && (
          <div className="absolute inset-0 z-30 flex items-center justify-center bg-slate-900/50 p-4">
            <div className="w-full max-w-md space-y-4 rounded-xl bg-white p-5 shadow-xl">
              <h3 className="text-base font-bold text-slate-900">Discard Unsaved Changes?</h3>
              <p className="text-sm text-slate-600">
                You have <strong>{pendingCount}</strong> folder(s) with unapplied permission changes
                for <strong>{client.companyName}</strong>. Continuing will discard these queued
                edits.
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDiscardAction(null)}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Keep Editing
                </button>
                <button
                  type="button"
                  onClick={confirmDiscard}
                  className="rounded-lg bg-rose-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-rose-700"
                >
                  Discard &amp; Continue
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
