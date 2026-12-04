import { useEffect, useState, type FormEvent } from 'react';
import { UserPlus, Shield, LogOut } from 'lucide-react';
import type { AdminUserRecord } from '@bursabrowser/shared';
import { apiRequest, ApiClientError, formatMalaysiaTime } from '../../api/client';
import { StatusBadge } from '../../components/StatusBadge';

export function AdministratorsPage() {
  const [admins, setAdmins] = useState<AdminUserRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const res = await apiRequest<{ administrators: AdminUserRecord[] }>(
        '/api/v1/admin/administrators'
      );
      setAdmins(res.administrators);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to load administrators.');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const toggleStatus = async (a: AdminUserRecord) => {
    const nextStatus = a.status === 'active' ? 'disabled' : 'active';
    try {
      await apiRequest(`/api/v1/admin/administrators/${a.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus })
      });
      await load();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to update administrator.');
    }
  };

  const revoke = async (id: string) => {
    try {
      await apiRequest(`/api/v1/admin/administrators/${id}/revoke-sessions`, {
        method: 'POST',
        body: JSON.stringify({})
      });
      await load();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to revoke sessions.');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Administrator Management</h1>
          <p className="text-sm text-slate-500">
            Super Administrator control over delegated administrators and permissions
          </p>
        </div>
        <button
          onClick={() => setShowCreate(true)}
          className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800"
        >
          <UserPlus className="h-4 w-4" /> Create Administrator
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
          {error}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
            <tr>
              <th className="px-4 py-3">Administrator</th>
              <th className="px-4 py-3">Role</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Sessions</th>
              <th className="px-4 py-3">Last Login (MYT)</th>
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {admins.map((a) => (
              <tr key={a.id}>
                <td className="px-4 py-3">
                  <div className="font-semibold text-slate-900">{a.fullName}</div>
                  <div className="text-xs text-slate-500">
                    @{a.username} · {a.email}
                  </div>
                </td>
                <td className="px-4 py-3">
                  <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                    <Shield className="h-3 w-3" /> {a.role}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <StatusBadge status={a.status} />
                </td>
                <td className="px-4 py-3 text-xs font-medium">{a.activeSessionCount}</td>
                <td className="px-4 py-3 text-xs text-slate-500">
                  {formatMalaysiaTime(a.lastLoginAt)}
                </td>
                <td className="px-4 py-3 text-right space-x-2">
                  <button
                    onClick={() => void toggleStatus(a)}
                    className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {a.status === 'active' ? 'Disable' : 'Activate'}
                  </button>
                  <button
                    onClick={() => void revoke(a.id)}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    <LogOut className="h-3 w-3" /> Revoke
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {showCreate && (
        <CreateAdminModal
          onClose={() => setShowCreate(false)}
          onCreated={() => {
            setShowCreate(false);
            void load();
          }}
        />
      )}
    </div>
  );
}

function CreateAdminModal({
  onClose,
  onCreated
}: {
  onClose: () => void;
  onCreated: () => void;
}) {
  const [fullName, setFullName] = useState('');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'admin' | 'super_admin'>('admin');
  const [canManageClients, setCanManageClients] = useState(true);
  const [canAssignFolders, setCanAssignFolders] = useState(true);
  const [canViewAudit, setCanViewAudit] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest('/api/v1/admin/administrators', {
        method: 'POST',
        body: JSON.stringify({
          fullName,
          username,
          email,
          password,
          role,
          mustChangePassword: true,
          adminCapabilities:
            role === 'admin'
              ? { canManageClients, canAssignFolders, canViewAudit }
              : {}
        })
      });
      onCreated();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to create administrator.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 px-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
        <h2 className="text-lg font-bold text-slate-900">Create Administrator</h2>
        {error && (
          <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {error}
          </div>
        )}
        <form onSubmit={handleSubmit} className="mt-4 space-y-3 text-sm">
          <input
            required
            placeholder="Full Name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
          />
          <input
            required
            placeholder="Username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
          />
          <input
            type="email"
            required
            placeholder="Email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
          />
          <input
            type="password"
            required
            minLength={12}
            placeholder="Temporary Password (min 12 chars)"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
          />
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as 'admin' | 'super_admin')}
            className="w-full rounded-lg border border-slate-300 px-3 py-1.5"
          >
            <option value="admin">Administrator</option>
            <option value="super_admin">Super Administrator</option>
          </select>

          {role === 'admin' && (
            <div className="space-y-1.5 rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
              <div className="font-semibold">Delegated Capabilities</div>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={canManageClients}
                  onChange={(e) => setCanManageClients(e.target.checked)}
                />
                Manage Clients
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={canAssignFolders}
                  onChange={(e) => setCanAssignFolders(e.target.checked)}
                />
                Assign Folders
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={canViewAudit}
                  onChange={(e) => setCanViewAudit(e.target.checked)}
                />
                View Audit Logs
              </label>
            </div>
          )}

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
              className="rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800"
            >
              Create
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
