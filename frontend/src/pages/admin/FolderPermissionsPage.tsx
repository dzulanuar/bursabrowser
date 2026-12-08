import { useEffect, useMemo, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import type { ClientListItem } from '@bursabrowser/shared';
import { apiRequest, ApiClientError } from '../../api/client';
import { ClientFolderPermissionsEditor } from './ClientFolderPermissionsEditor';

export function FolderPermissionsPage() {
  const [clients, setClients] = useState<ClientListItem[]>([]);
  const [selectedClientId, setSelectedClientId] = useState<string>('');
  const [reloadSignal, setReloadSignal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [pendingNavAction, setPendingNavAction] = useState<
    { type: 'switch_client'; clientId: string } | { type: 'refresh' } | null
  >(null);

  useEffect(() => {
    let cancelled = false;
    async function loadAllClients() {
      try {
        const allItems: ClientListItem[] = [];
        let page = 1;
        let total = 0;
        do {
          const res = await apiRequest<{ items: ClientListItem[]; total: number }>(
            `/api/v1/admin/clients?page=${page}&pageSize=100`
          );
          allItems.push(...res.items);
          total = res.total;
          page += 1;
        } while (allItems.length < total && page <= 10);

        if (!cancelled) {
          setClients(allItems);
          if (allItems[0]) {
            setSelectedClientId(allItems[0].id);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof ApiClientError ? err.message : 'Failed to load clients.');
        }
      }
    }
    void loadAllClients();
    return () => {
      cancelled = true;
    };
  }, []);

  const selectedClient = useMemo(
    () => clients.find((c) => c.id === selectedClientId) ?? null,
    [clients, selectedClientId]
  );

  const hasPending = pendingCount > 0;

  const requestClientChange = (nextClientId: string) => {
    if (nextClientId === selectedClientId) return;
    if (hasPending) {
      setPendingNavAction({ type: 'switch_client', clientId: nextClientId });
      return;
    }
    setSelectedClientId(nextClientId);
  };

  const requestRefresh = () => {
    if (!selectedClientId) return;
    if (hasPending) {
      setPendingNavAction({ type: 'refresh' });
      return;
    }
    setReloadSignal((s) => s + 1);
  };

  const confirmPendingNavAction = () => {
    const action = pendingNavAction;
    setPendingNavAction(null);
    if (!action) return;
    if (action.type === 'switch_client') {
      setPendingCount(0);
      setSelectedClientId(action.clientId);
    } else {
      setReloadSignal((s) => s + 1);
    }
  };

  return (
    <div className="space-y-4">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Folder &amp; Permission Management</h1>
          <p className="text-sm text-slate-500">
            Tick folders to assign access, untick to revoke, configure restrictions, and apply all
            changes at once.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Select client"
            value={selectedClientId}
            onChange={(e) => requestClientChange(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 shadow-sm"
          >
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.companyName} ({c.clientCode})
              </option>
            ))}
          </select>
          <button
            onClick={requestRefresh}
            disabled={loading || !selectedClient}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 shadow-sm hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Sync &amp; Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
          <span>{error}</span>
          <button onClick={() => setError(null)} className="text-rose-500 hover:text-rose-700">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Unsaved Changes Confirmation Modal */}
      {pendingNavAction && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl space-y-4">
            <h2 className="text-base font-bold text-slate-900">Discard Unsaved Changes?</h2>
            <p className="text-sm text-slate-600">
              You have <strong>{pendingCount}</strong> folder(s) with unapplied permission changes
              for <strong>{selectedClient?.companyName ?? 'this client'}</strong>. Continuing will
              discard these queued edits.
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setPendingNavAction(null)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                Keep Editing
              </button>
              <button
                onClick={confirmPendingNavAction}
                className="rounded-lg bg-rose-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-rose-700"
              >
                Discard &amp; Continue
              </button>
            </div>
          </div>
        </div>
      )}

      {selectedClient ? (
        <ClientFolderPermissionsEditor
          client={selectedClient}
          reloadSignal={reloadSignal}
          onLoadingChange={setLoading}
          onPendingCountChange={setPendingCount}
        />
      ) : (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500 shadow-sm">
          No clients found. Create a client first in Client Management to assign folders.
        </div>
      )}
    </div>
  );
}
