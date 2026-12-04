import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Plus, Search, RefreshCw, KeyRound, Ban, CheckCircle, Trash2, LogOut } from 'lucide-react';
import type {
  AccountStatus,
  ClientDetail,
  ClientListItem
} from '@bursabrowser/shared';
import { apiRequest, ApiClientError, formatMalaysiaTime } from '../../api/client';
import { StatusBadge } from '../../components/StatusBadge';

export function ClientsPage({ canDelete }: { canDelete: boolean }) {
  const [clients, setClients] = useState<ClientListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ClientDetail | null>(null);
  const [showCreate, setShowCreate] = useState(false);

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

  const changeStatus = async (id: string, status: AccountStatus) => {
    if (!window.confirm(`Change client status to "${status}"?`)) return;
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
              onStatusChange={(status) => void changeStatus(selected.id, status)}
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
    </div>
  );
}

function ClientDetailPanel({
  client,
  canDelete,
  onStatusChange,
  onRevokeSessions,
  onDelete,
  onUpdated
}: {
  client: ClientDetail;
  canDelete: boolean;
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

      <div className="flex flex-wrap gap-2 pt-1">
        {client.status !== 'active' && (
          <button
            onClick={() => onStatusChange('active')}
            className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
          >
            <CheckCircle className="h-3.5 w-3.5" /> Activate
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
