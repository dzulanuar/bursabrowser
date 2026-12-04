import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  FolderCheck,
  Ban,
  ShieldAlert,
  RefreshCw,
  Check
} from 'lucide-react';
import type {
  ClientFolderTreeNode,
  ClientListItem,
  EffectivePermissionState,
  PermissionMutationPayload,
  PermissionPreviewItem,
  PermissionRuleEffect
} from '@bursabrowser/shared';
import { apiRequest, ApiClientError } from '../../api/client';

const STATE_BADGE: Record<EffectivePermissionState, { label: string; cls: string }> = {
  EXPLICITLY_GRANTED: {
    label: 'Assigned',
    cls: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20'
  },
  INHERITED: {
    label: 'Inherited',
    cls: 'bg-blue-50 text-blue-700 ring-blue-600/20'
  },
  EXPLICITLY_DENIED: {
    label: 'Explicitly Denied',
    cls: 'bg-rose-50 text-rose-700 ring-rose-600/20'
  },
  HIDDEN: {
    label: 'Hidden',
    cls: 'bg-slate-200 text-slate-800 ring-slate-600/20'
  },
  DISABLED: {
    label: 'Disabled',
    cls: 'bg-amber-50 text-amber-800 ring-amber-600/20'
  },
  REVOKED: {
    label: 'Revoked',
    cls: 'bg-orange-50 text-orange-800 ring-orange-600/20'
  },
  NOT_ASSIGNED: {
    label: 'Not Assigned',
    cls: 'bg-slate-50 text-slate-500 ring-slate-300'
  }
};

export function FolderPermissionsPage() {
  const [clients, setClients] = useState<ClientListItem[]>([]);
  const [selectedClientId, setSelectedClientId] = useState<string>('');
  const [tree, setTree] = useState<ClientFolderTreeNode[]>([]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<PermissionMutationPayload>({});
  const [preview, setPreview] = useState<{
    changes: PermissionPreviewItem[];
    summary: { granted: number; revoked: number; restricted: number };
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiRequest<{ items: ClientListItem[] }>('/api/v1/admin/clients?page=1&pageSize=100')
      .then((res) => {
        setClients(res.items);
        if (res.items[0]) {
          setSelectedClientId(res.items[0].id);
        }
      })
      .catch((err) => setError(err instanceof ApiClientError ? err.message : 'Failed to load clients.'));
  }, []);

  const loadTree = useCallback(async (clientId: string) => {
    if (!clientId) return;
    setLoading(true);
    setError(null);
    setPending({});
    setPreview(null);
    try {
      const res = await apiRequest<{ tree: ClientFolderTreeNode[] }>(
        `/api/v1/admin/clients/${clientId}/folder-tree`
      );
      setTree(res.tree);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to load folder tree.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedClientId) {
      void loadTree(selectedClientId);
    }
  }, [selectedClientId, loadTree]);

  const hasPending = useMemo(() => {
    return (
      (pending.assignmentsToAdd?.length ?? 0) > 0 ||
      (pending.assignmentsToRevoke?.length ?? 0) > 0 ||
      (pending.rulesToSet?.length ?? 0) > 0 ||
      (pending.rulesToClear?.length ?? 0) > 0
    );
  }, [pending]);

  const childrenMap = useMemo(() => {
    const map = new Map<string | null, ClientFolderTreeNode[]>();
    for (const node of tree) {
      const list = map.get(node.parentId) ?? [];
      list.push(node);
      map.set(node.parentId, list);
    }
    return map;
  }, [tree]);

  const visibleNodes = useMemo(() => {
    const out: ClientFolderTreeNode[] = [];
    const walk = (parentId: string | null) => {
      const children = childrenMap.get(parentId) ?? [];
      for (const node of children) {
        out.push(node);
        if (!collapsed.has(node.id)) {
          walk(node.id);
        }
      }
    };
    walk(null);
    return out;
  }, [childrenMap, collapsed]);

  const queueAssign = (node: ClientFolderTreeNode) => {
    setPreview(null);
    setPending((prev) => {
      const adds = (prev.assignmentsToAdd ?? []).filter((a) => a.folderId !== node.id);
      const revokes = (prev.assignmentsToRevoke ?? []).filter((id) => id !== node.id);
      const rulesClear = [...(prev.rulesToClear ?? []), { folderId: node.id, effect: 'revoked' as const }];
      adds.push({
        folderId: node.id,
        scope: node.isRoot ? 'root_recursive' : 'subfolder_recursive'
      });
      return { ...prev, assignmentsToAdd: adds, assignmentsToRevoke: revokes, rulesToClear: rulesClear };
    });
  };

  const queueRevoke = (node: ClientFolderTreeNode) => {
    setPreview(null);
    setPending((prev) => {
      const adds = (prev.assignmentsToAdd ?? []).filter((a) => a.folderId !== node.id);
      const revokes = Array.from(new Set([...(prev.assignmentsToRevoke ?? []), node.id]));
      const rules = [...(prev.rulesToSet ?? [])];
      if (!node.isRoot && node.inheritedFromPath) {
        // Explicit revocation under an assigned root must block inherited access
        rules.push({ folderId: node.id, effect: 'revoked' });
      }
      return { ...prev, assignmentsToAdd: adds, assignmentsToRevoke: revokes, rulesToSet: rules };
    });
  };

  const queueToggleRule = (node: ClientFolderTreeNode, effect: PermissionRuleEffect) => {
    setPreview(null);
    const currentlyActive = node.activeClientRules.includes(effect);
    setPending((prev) => {
      if (currentlyActive) {
        const clears = [...(prev.rulesToClear ?? []), { folderId: node.id, effect }];
        const sets = (prev.rulesToSet ?? []).filter(
          (r) => !(r.folderId === node.id && r.effect === effect)
        );
        return { ...prev, rulesToClear: clears, rulesToSet: sets };
      } else {
        const sets = [
          ...(prev.rulesToSet ?? []).filter(
            (r) => !(r.folderId === node.id && r.effect === effect)
          ),
          { folderId: node.id, effect }
        ];
        const clears = (prev.rulesToClear ?? []).filter(
          (c) => !(c.folderId === node.id && c.effect === effect)
        );
        return { ...prev, rulesToSet: sets, rulesToClear: clears };
      }
    });
  };

  const runPreview = async () => {
    if (!selectedClientId) return;
    setError(null);
    try {
      const res = await apiRequest<{
        changes: PermissionPreviewItem[];
        summary: { granted: number; revoked: number; restricted: number };
      }>(`/api/v1/admin/clients/${selectedClientId}/permissions/preview`, {
        method: 'POST',
        body: JSON.stringify(pending)
      });
      setPreview(res);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Preview failed.');
    }
  };

  const applyChanges = async () => {
    if (!selectedClientId) return;
    setError(null);
    try {
      const res = await apiRequest<{ tree: ClientFolderTreeNode[] }>(
        `/api/v1/admin/clients/${selectedClientId}/permissions`,
        {
          method: 'PUT',
          body: JSON.stringify(pending)
        }
      );
      setTree(res.tree);
      setPending({});
      setPreview(null);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to save permissions.');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Folder &amp; Permission Management</h1>
          <p className="text-sm text-slate-500">
            Assign root folders or individual subfolders with hierarchical inheritance and explicit
            restrictions
          </p>
        </div>

        <div className="flex items-center gap-2">
          <select
            value={selectedClientId}
            onChange={(e) => setSelectedClientId(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium"
          >
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.companyName} ({c.clientCode})
              </option>
            ))}
          </select>
          <button
            onClick={() => void loadTree(selectedClientId)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="h-4 w-4" /> Sync &amp; Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
          {error}
        </div>
      )}

      {hasPending && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3">
          <div className="text-sm text-blue-900">
            <strong>Pending permission changes queued.</strong> Preview the effective access diff
            before applying.
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                setPending({});
                setPreview(null);
              }}
              className="rounded-lg border border-blue-300 bg-white px-3 py-1.5 text-xs font-medium text-blue-800"
            >
              Discard
            </button>
            <button
              onClick={() => void runPreview()}
              className="rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-blue-700 ring-1 ring-blue-300 hover:bg-blue-100"
            >
              Preview Impact
            </button>
            <button
              onClick={() => void applyChanges()}
              className="inline-flex items-center gap-1 rounded-lg bg-blue-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-800"
            >
              <Check className="h-3.5 w-3.5" /> Apply Permissions
            </button>
          </div>
        </div>
      )}

      {preview && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-900">Effective Permission Preview</h2>
            <div className="flex gap-3 text-xs font-semibold">
              <span className="text-emerald-700">+{preview.summary.granted} Granted</span>
              <span className="text-orange-700">-{preview.summary.revoked} Revoked</span>
              <span className="text-rose-700">{preview.summary.restricted} Restricted</span>
            </div>
          </div>
          <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 text-xs">
            {preview.changes.filter((c) => c.changed).length === 0 ? (
              <div className="py-3 text-slate-500">No effective access changes detected.</div>
            ) : (
              preview.changes
                .filter((c) => c.changed)
                .map((c) => (
                  <div key={c.folderId} className="flex items-center justify-between py-2">
                    <span className="font-mono text-slate-800">{c.repoRelPath}</span>
                    <span className="flex items-center gap-2">
                      <span className="text-slate-500">{c.previousState}</span>
                      <span>→</span>
                      <span
                        className={`font-semibold ${
                          c.proposedAccessible ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {c.proposedState}
                      </span>
                    </span>
                  </div>
                ))
            )}
          </div>
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        {loading ? (
          <div className="p-8 text-center text-sm text-slate-400">
            Scanning repository and evaluating hierarchical permissions...
          </div>
        ) : visibleNodes.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">
            No folders discovered under the configured repository root.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {visibleNodes.map((node) => {
              const hasChildren = (childrenMap.get(node.id)?.length ?? 0) > 0;
              const isCollapsed = collapsed.has(node.id);
              const badge = STATE_BADGE[node.effectiveState];
              const isDirectAssigned = Boolean(node.directAssignment);

              return (
                <div
                  key={node.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 hover:bg-slate-50"
                >
                  <div
                    className="flex items-center gap-2"
                    style={{ paddingLeft: `${node.depth * 22}px` }}
                  >
                    {hasChildren ? (
                      <button
                        onClick={() =>
                          setCollapsed((prev) => {
                            const next = new Set(prev);
                            if (next.has(node.id)) next.delete(node.id);
                            else next.add(node.id);
                            return next;
                          })
                        }
                        className="rounded p-0.5 text-slate-500 hover:bg-slate-200"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-4 w-4" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                      </button>
                    ) : (
                      <span className="w-5" />
                    )}

                    <Folder
                      className={`h-4 w-4 ${
                        node.accessible ? 'text-blue-600' : 'text-slate-400'
                      }`}
                    />
                    <span className="text-sm font-medium text-slate-900">{node.name}</span>
                    {node.isRoot && (
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-600">
                        Root
                      </span>
                    )}
                    <span
                      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${badge.cls}`}
                    >
                      {node.isRoot && isDirectAssigned ? 'ROOT ASSIGNED' : badge.label}
                    </span>
                    {node.globalStatus !== 'active' && (
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium uppercase text-white">
                        Global: {node.globalStatus}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {!isDirectAssigned ? (
                      <button
                        onClick={() => queueAssign(node)}
                        className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100"
                      >
                        <FolderCheck className="h-3.5 w-3.5" />
                        {node.isRoot ? 'Assign Root' : 'Assign Folder'}
                      </button>
                    ) : (
                      <button
                        onClick={() => queueRevoke(node)}
                        className="rounded border border-orange-200 bg-orange-50 px-2 py-1 text-xs font-medium text-orange-700 hover:bg-orange-100"
                      >
                        Revoke Assignment
                      </button>
                    )}

                    <button
                      onClick={() => queueToggleRule(node, 'hidden')}
                      className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium ${
                        node.activeClientRules.includes('hidden')
                          ? 'border-slate-700 bg-slate-800 text-white'
                          : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {node.activeClientRules.includes('hidden') ? (
                        <>
                          <Eye className="h-3.5 w-3.5" /> Unhide
                        </>
                      ) : (
                        <>
                          <EyeOff className="h-3.5 w-3.5" /> Hide
                        </>
                      )}
                    </button>

                    <button
                      onClick={() => queueToggleRule(node, 'disabled')}
                      className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium ${
                        node.activeClientRules.includes('disabled')
                          ? 'border-amber-700 bg-amber-600 text-white'
                          : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <Ban className="h-3.5 w-3.5" />
                      {node.activeClientRules.includes('disabled') ? 'Enable' : 'Disable'}
                    </button>

                    <button
                      onClick={() => queueToggleRule(node, 'explicit_deny')}
                      className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium ${
                        node.activeClientRules.includes('explicit_deny')
                          ? 'border-rose-700 bg-rose-600 text-white'
                          : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <ShieldAlert className="h-3.5 w-3.5" />
                      {node.activeClientRules.includes('explicit_deny') ? 'Clear Deny' : 'Deny'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
