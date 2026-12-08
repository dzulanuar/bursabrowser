import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Eye,
  EyeOff,
  Filter,
  Folder,
  Pencil,
  RotateCcw,
  Search,
  ShieldAlert,
  X
} from 'lucide-react';
import type {
  AssignmentScope,
  ClientFolderTreeNode,
  ClientListItem,
  EffectivePermissionState,
  PermissionMutationPayload,
  PermissionPreviewItem,
  PermissionRuleEffect
} from '@bursabrowser/shared';
import { apiRequest, ApiClientError } from '../../api/client';
import { StatusBadge } from '../../components/StatusBadge';
import {
  buildVisibleTreeItems,
  clearNodePending,
  computeDraftMap,
  countPendingChanges,
  getAncestorIdsForAssigned,
  getMatchingAncestorIds,
  matchesFilter,
  queueAssignForNodes,
  queueRevokeForNodes,
  queueRuleForNodes,
  type TreeFilterMode
} from './folderPermissionsHelpers';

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

const RULE_LABELS: Record<PermissionRuleEffect, string> = {
  hidden: 'Hide',
  disabled: 'Disable',
  explicit_deny: 'Deny',
  revoked: 'Revoke'
};

export interface ClientFolderPermissionsEditorProps {
  client: Pick<ClientListItem, 'id' | 'companyName' | 'clientCode' | 'status'>;
  reloadSignal?: number;
  showClientIdentity?: boolean;
  onLoadingChange?: (loading: boolean) => void;
  onPendingCountChange?: (count: number) => void;
  onApplied?: () => void;
}

export function ClientFolderPermissionsEditor({
  client,
  reloadSignal = 0,
  showClientIdentity = true,
  onLoadingChange,
  onPendingCountChange,
  onApplied
}: ClientFolderPermissionsEditorProps) {
  const [tree, setTree] = useState<ClientFolderTreeNode[]>([]);

  // Collapsed by default: expanded starts empty so only root folders show initially
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [filterMode, setFilterMode] = useState<TreeFilterMode>('assigned');
  const [searchQuery, setSearchQuery] = useState('');
  const [defaultAssignScope, setDefaultAssignScope] = useState<'recursive' | 'folder_only'>(
    'recursive'
  );

  const [pending, setPending] = useState<PermissionMutationPayload>({});
  const [preview, setPreview] = useState<{
    changes: PermissionPreviewItem[];
    summary: { granted: number; revoked: number; restricted: number };
  } | null>(null);

  const [editingMountNodeId, setEditingMountNodeId] = useState<string | null>(null);
  const [mountNameDraft, setMountNameDraft] = useState('');
  const [mountScopeDraft, setMountScopeDraft] = useState<AssignmentScope>('root_recursive');

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);

  const toggleAllCheckboxRef = useRef<HTMLInputElement | null>(null);
  const prevClientIdRef = useRef<string | null>(null);

  const loadTree = useCallback(
    async (clientId: string, opts: { preserveFilter?: boolean } = {}) => {
      if (!clientId) return;
      setLoading(true);
      onLoadingChange?.(true);
      setError(null);
      setPending({});
      setPreview(null);
      setEditingMountNodeId(null);
      if (!opts.preserveFilter) {
        setFilterMode('assigned');
        setSearchQuery('');
      }
      try {
        const res = await apiRequest<{ tree: ClientFolderTreeNode[] }>(
          `/api/v1/admin/clients/${clientId}/folder-tree`
        );
        setTree(res.tree);
        if (!opts.preserveFilter) {
          const freshDraftMap = computeDraftMap(res.tree, {});
          setExpanded(getAncestorIdsForAssigned(res.tree, freshDraftMap));
        }
      } catch (err) {
        setError(err instanceof ApiClientError ? err.message : 'Failed to load folder tree.');
      } finally {
        setLoading(false);
        onLoadingChange?.(false);
      }
    },
    [onLoadingChange]
  );

  useEffect(() => {
    const clientChanged = prevClientIdRef.current !== client.id;
    prevClientIdRef.current = client.id;
    setSuccessBanner(null);
    void loadTree(client.id, { preserveFilter: !clientChanged && reloadSignal > 0 });
  }, [client.id, reloadSignal, loadTree]);

  const serverDraftMap = useMemo(() => computeDraftMap(tree, {}), [tree]);
  const draftMap = useMemo(() => computeDraftMap(tree, pending), [tree, pending]);
  const pendingStats = useMemo(() => countPendingChanges(tree, pending), [tree, pending]);
  const hasPending = pendingStats.totalRows > 0;

  useEffect(() => {
    onPendingCountChange?.(pendingStats.totalRows);
  }, [pendingStats.totalRows, onPendingCountChange]);

  useEffect(() => {
    if (!hasPending) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasPending]);

  const childrenMap = useMemo(() => {
    const map = new Map<string | null, ClientFolderTreeNode[]>();
    for (const node of tree) {
      const list = map.get(node.parentId) ?? [];
      list.push(node);
      map.set(node.parentId, list);
    }
    return map;
  }, [tree]);

  const summaryCounts = useMemo(() => {
    let direct = 0;
    let accessible = 0;
    let notAssigned = 0;
    let restricted = 0;

    for (const node of tree) {
      const draft = draftMap.get(node.id);
      if (!draft) continue;
      if (draft.isDirectAssigned) direct += 1;
      if (draft.effectiveAccessibleDraft || draft.isDirectAssigned) accessible += 1;
      if (matchesFilter(node, draft, 'not_assigned')) notAssigned += 1;
      if (matchesFilter(node, draft, 'restricted')) restricted += 1;
    }

    return {
      total: tree.length,
      direct,
      accessible,
      notAssigned,
      restricted
    };
  }, [tree, draftMap]);

  const visibleItems = useMemo(
    () =>
      buildVisibleTreeItems({
        tree,
        childrenMap,
        expanded,
        draftMap,
        filterMode,
        searchQuery
      }),
    [tree, childrenMap, expanded, draftMap, filterMode, searchQuery]
  );

  const isNodeChecked = (draft: { isDirectAssigned: boolean; isInheritedDraft: boolean }) =>
    draft.isDirectAssigned || draft.isInheritedDraft;

  const visibleCheckedCount = useMemo(
    () => visibleItems.filter((item) => isNodeChecked(item.draft)).length,
    [visibleItems]
  );

  const allVisibleChecked =
    visibleItems.length > 0 && visibleCheckedCount === visibleItems.length;
  const someVisibleChecked =
    visibleCheckedCount > 0 && visibleCheckedCount < visibleItems.length;

  useEffect(() => {
    if (toggleAllCheckboxRef.current) {
      toggleAllCheckboxRef.current.indeterminate = someVisibleChecked;
    }
  }, [someVisibleChecked]);

  const applyPendingUpdate = (
    updater: (prev: PermissionMutationPayload) => PermissionMutationPayload
  ) => {
    setPreview(null);
    setSuccessBanner(null);
    setPending(updater);
  };

  // Direct checkbox behavior: tick = assign, untick = revoke
  const handleToggleNodeCheckbox = (node: ClientFolderTreeNode, currentlyChecked: boolean) => {
    if (currentlyChecked) {
      applyPendingUpdate((prev) => queueRevokeForNodes(prev, [node], draftMap));
    } else {
      applyPendingUpdate((prev) =>
        queueAssignForNodes(prev, [node], {
          scopeOverride: defaultAssignScope === 'folder_only' ? 'folder_only' : undefined
        })
      );
    }
  };

  const handleToggleAllVisible = () => {
    if (visibleItems.length === 0) return;
    if (allVisibleChecked) {
      const toRevoke = visibleItems
        .filter((item) => isNodeChecked(item.draft))
        .map((item) => item.node);
      applyPendingUpdate((prev) => queueRevokeForNodes(prev, toRevoke, draftMap));
    } else {
      const toAssign = visibleItems
        .filter((item) => !isNodeChecked(item.draft))
        .map((item) => item.node);
      applyPendingUpdate((prev) =>
        queueAssignForNodes(prev, toAssign, {
          scopeOverride: defaultAssignScope === 'folder_only' ? 'folder_only' : undefined
        })
      );
    }
  };

  const handleFilterChange = (nextFilter: TreeFilterMode) => {
    setFilterMode(nextFilter);
    if (
      nextFilter === 'assigned' ||
      nextFilter === 'direct_assigned' ||
      nextFilter === 'restricted'
    ) {
      setExpanded(
        getMatchingAncestorIds({
          tree,
          draftMap,
          filterMode: nextFilter,
          searchQuery
        })
      );
    } else if (nextFilter === 'all' && !searchQuery.trim()) {
      setExpanded(new Set());
    }
  };

  const handleSearchChange = (nextSearch: string) => {
    setSearchQuery(nextSearch);
    if (nextSearch.trim().length > 0) {
      setExpanded(
        getMatchingAncestorIds({
          tree,
          draftMap,
          filterMode,
          searchQuery: nextSearch
        })
      );
    } else if (filterMode === 'all') {
      setExpanded(new Set());
    }
  };

  const expandAll = () => {
    const withChildren = new Set<string>();
    for (const [parentId, kids] of childrenMap.entries()) {
      if (parentId && kids.length > 0) {
        withChildren.add(parentId);
      }
    }
    setExpanded(withChildren);
  };

  const collapseAll = () => {
    setExpanded(new Set());
  };

  const openMountEditor = (node: ClientFolderTreeNode) => {
    const draft = draftMap.get(node.id);
    if (!draft) return;
    setEditingMountNodeId(node.id);
    setMountNameDraft(draft.virtualMountName);
    setMountScopeDraft(draft.assignmentScope);
  };

  const saveMountEdit = (node: ClientFolderTreeNode) => {
    const trimmed = mountNameDraft.trim();
    if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes(':')) {
      setError('Virtual mount name cannot be empty or contain /, \\, or : characters.');
      return;
    }
    setError(null);
    applyPendingUpdate((prev) =>
      queueAssignForNodes(prev, [node], {
        scopeOverride: mountScopeDraft,
        virtualMountName: trimmed
      })
    );
    setEditingMountNodeId(null);
  };

  const runPreview = async () => {
    if (!client.id || !hasPending) return;
    setError(null);
    setPreviewing(true);
    try {
      const res = await apiRequest<{
        changes: PermissionPreviewItem[];
        summary: { granted: number; revoked: number; restricted: number };
      }>(`/api/v1/admin/clients/${client.id}/permissions/preview`, {
        method: 'POST',
        body: JSON.stringify(pending)
      });
      setPreview(res);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Preview failed.');
    } finally {
      setPreviewing(false);
    }
  };

  const applyChanges = async () => {
    if (!client.id || !hasPending) return;
    setError(null);
    setSaving(true);
    try {
      const res = await apiRequest<{ tree: ClientFolderTreeNode[] }>(
        `/api/v1/admin/clients/${client.id}/permissions`,
        {
          method: 'PUT',
          body: JSON.stringify(pending)
        }
      );
      setTree(res.tree);
      setPending({});
      setPreview(null);
      setEditingMountNodeId(null);

      // After applying, show only assigned folders for this client
      const freshDraftMap = computeDraftMap(res.tree, {});
      setFilterMode('assigned');
      setSearchQuery('');
      setExpanded(getAncestorIdsForAssigned(res.tree, freshDraftMap));

      setSuccessBanner(
        `Permissions saved for ${client.companyName}. Displaying Assigned & Inherited folders.`
      );
      onApplied?.();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to save permissions.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Selected Client Summary Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
        {showClientIdentity ? (
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-sm font-semibold text-slate-900">{client.companyName}</span>
            <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-600">
              {client.clientCode}
            </span>
            <StatusBadge status={client.status} />
          </div>
        ) : (
          <div className="text-xs font-medium text-slate-500">Filter by folder access state:</div>
        )}

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            onClick={() => handleFilterChange('direct_assigned')}
            className={`rounded-lg px-2.5 py-1 font-medium transition ${
              filterMode === 'direct_assigned'
                ? 'bg-emerald-600 text-white'
                : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
            }`}
          >
            Direct Assigned: <strong>{summaryCounts.direct}</strong>
          </button>
          <button
            onClick={() => handleFilterChange('assigned')}
            className={`rounded-lg px-2.5 py-1 font-medium transition ${
              filterMode === 'assigned'
                ? 'bg-blue-600 text-white'
                : 'bg-blue-50 text-blue-700 hover:bg-blue-100'
            }`}
          >
            Accessible Total: <strong>{summaryCounts.accessible}</strong>
          </button>
          <button
            onClick={() => handleFilterChange('restricted')}
            className={`rounded-lg px-2.5 py-1 font-medium transition ${
              filterMode === 'restricted'
                ? 'bg-rose-600 text-white'
                : 'bg-rose-50 text-rose-700 hover:bg-rose-100'
            }`}
          >
            Restricted: <strong>{summaryCounts.restricted}</strong>
          </button>
          <button
            onClick={() => handleFilterChange('not_assigned')}
            className={`rounded-lg px-2.5 py-1 font-medium transition ${
              filterMode === 'not_assigned'
                ? 'bg-slate-700 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            Not Assigned: <strong>{summaryCounts.notAssigned}</strong>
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

      {successBanner && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
            <span>{successBanner}</span>
          </div>
          <div className="flex items-center gap-2">
            {filterMode !== 'all' && (
              <button
                onClick={() => {
                  handleFilterChange('all');
                  setSuccessBanner(null);
                }}
                className="rounded-lg border border-emerald-300 bg-white px-2.5 py-1 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
              >
                Show All Folders
              </button>
            )}
            <button
              onClick={() => setSuccessBanner(null)}
              className="text-emerald-700 hover:text-emerald-900"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Sticky Toolbar: Search + Filter + Default Scope + Expand/Collapse + Apply Bar */}
      <div className="sticky top-0 z-20 space-y-2.5 rounded-xl border border-slate-200 bg-white/95 p-3 shadow-sm backdrop-blur">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-1 flex-wrap items-center gap-2 min-w-[260px]">
            <div className="relative flex-1 min-w-[180px] max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => handleSearchChange(e.target.value)}
                placeholder="Search folder name or path..."
                className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-9 pr-8 text-sm focus:border-blue-500 focus:outline-none"
              />
              {searchQuery && (
                <button
                  onClick={() => handleSearchChange('')}
                  className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-600"
                  aria-label="Clear search"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            <div className="inline-flex items-center gap-1.5">
              <Filter className="h-4 w-4 text-slate-400" />
              <select
                aria-label="Filter folders by assignment status"
                value={filterMode}
                onChange={(e) => handleFilterChange(e.target.value as TreeFilterMode)}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-medium text-slate-700"
              >
                <option value="all">All Folders ({summaryCounts.total})</option>
                <option value="assigned">Assigned &amp; Inherited ({summaryCounts.accessible})</option>
                <option value="direct_assigned">
                  Directly Assigned Only ({summaryCounts.direct})
                </option>
                <option value="not_assigned">Not Assigned ({summaryCounts.notAssigned})</option>
                <option value="restricted">Restricted ({summaryCounts.restricted})</option>
              </select>
            </div>

            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600">
              <span>Tick assigns:</span>
              <select
                aria-label="Default assignment scope when ticking folders"
                value={defaultAssignScope}
                onChange={(e) =>
                  setDefaultAssignScope(e.target.value as 'recursive' | 'folder_only')
                }
                className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs font-medium text-slate-700"
              >
                <option value="recursive">Recursive (with subfolders)</option>
                <option value="folder_only">This Folder Only</option>
              </select>
            </label>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              onClick={expandAll}
              disabled={tree.length === 0}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <ChevronsUpDown className="h-3.5 w-3.5" /> Expand All
            </button>
            <button
              onClick={collapseAll}
              disabled={expanded.size === 0}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <ChevronsDownUp className="h-3.5 w-3.5" /> Collapse All
            </button>
          </div>
        </div>

        {/* Queued Changes & Apply Bar */}
        {hasPending && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-blue-900">
              <strong className="text-sm">
                {pendingStats.totalRows} folder(s) queued for update:
              </strong>
              {pendingStats.assigns > 0 && (
                <span className="rounded-full bg-emerald-100 px-2 py-0.5 font-semibold text-emerald-800">
                  +{pendingStats.assigns} Assign
                </span>
              )}
              {pendingStats.revokes > 0 && (
                <span className="rounded-full bg-orange-100 px-2 py-0.5 font-semibold text-orange-800">
                  -{pendingStats.revokes} Revoke
                </span>
              )}
              {pendingStats.ruleChanges > 0 && (
                <span className="rounded-full bg-slate-200 px-2 py-0.5 font-semibold text-slate-800">
                  {pendingStats.ruleChanges} Rule Change(s)
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  setPending({});
                  setPreview(null);
                }}
                disabled={saving}
                className="rounded-lg border border-blue-300 bg-white px-3 py-1.5 text-xs font-medium text-blue-800 hover:bg-blue-100 disabled:opacity-50"
              >
                Discard All
              </button>
              <button
                onClick={() => void runPreview()}
                disabled={saving || previewing}
                className="rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-blue-700 ring-1 ring-blue-300 hover:bg-blue-100 disabled:opacity-50"
              >
                {previewing ? 'Previewing...' : 'Preview Impact'}
              </button>
              <button
                onClick={() => void applyChanges()}
                disabled={saving}
                className="inline-flex items-center gap-1 rounded-lg bg-blue-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
              >
                <Check className="h-3.5 w-3.5" />
                {saving ? 'Applying...' : `Apply All Changes (${pendingStats.totalRows})`}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Preview Diff Panel */}
      {preview && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-900">Effective Permission Preview</h2>
            <div className="flex items-center gap-3 text-xs font-semibold">
              <span className="text-emerald-700">+{preview.summary.granted} Granted</span>
              <span className="text-orange-700">-{preview.summary.revoked} Revoked</span>
              <span className="text-rose-700">{preview.summary.restricted} Restricted</span>
              <button
                onClick={() => setPreview(null)}
                className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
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

      {/* Folder Tree Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        {/* Tree List Header */}
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs font-semibold text-slate-600">
          <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
            <input
              ref={toggleAllCheckboxRef}
              type="checkbox"
              checked={allVisibleChecked}
              disabled={visibleItems.length === 0}
              onChange={handleToggleAllVisible}
              className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
            />
            <span>
              Assign / Revoke All Visible ({visibleCheckedCount}/{visibleItems.length} checked
              {visibleItems.length !== tree.length ? ` · ${tree.length} total` : ''})
            </span>
          </label>
          <span className="hidden sm:inline">
            {filterMode === 'all' && !searchQuery
              ? 'Subfolders collapsed by default — tick to assign, untick to revoke'
              : `Filtered view (${filterMode.replace('_', ' ')})`}
          </span>
        </div>

        {loading ? (
          <div className="p-8 text-center text-sm text-slate-400">
            Scanning repository and evaluating hierarchical permissions...
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="p-8 text-center space-y-2">
            <div className="text-sm text-slate-500">
              {tree.length === 0
                ? 'No folders discovered under the configured repository root.'
                : 'No folders match the current filter or search.'}
            </div>
            {tree.length > 0 && (filterMode !== 'all' || searchQuery) && (
              <button
                onClick={() => {
                  handleFilterChange('all');
                  setSearchQuery('');
                }}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Reset Filters
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {visibleItems.map(({ node, draft, hasChildren, isContextOnly }) => {
              const isExpanded = expanded.has(node.id);
              const badge = STATE_BADGE[node.effectiveState];
              const isChecked = isNodeChecked(draft);

              return (
                <div
                  key={node.id}
                  className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 transition-colors ${
                    draft.hasPending
                      ? 'border-l-4 border-l-blue-600 bg-blue-50/60'
                      : isChecked
                        ? 'bg-emerald-50/30 hover:bg-emerald-50/60'
                        : 'hover:bg-slate-50'
                  }`}
                >
                  {/* Left: Assign Checkbox + Indent + Chevron + Name + Badges + Context */}
                  <div className="flex items-start gap-2.5 min-w-[260px] flex-1">
                    <input
                      type="checkbox"
                      aria-label={`Assign ${node.repoRelPath}`}
                      checked={isChecked}
                      onChange={() => handleToggleNodeCheckbox(node, isChecked)}
                      title={
                        isChecked
                          ? 'Untick to revoke access'
                          : 'Tick to assign this folder to client'
                      }
                      className="mt-1 h-4 w-4 cursor-pointer rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                    />

                    <div
                      className="flex items-start gap-2 min-w-0 flex-1"
                      style={{ paddingLeft: `${node.depth * 20}px` }}
                    >
                      {hasChildren ? (
                        <button
                          onClick={() =>
                            setExpanded((prev) => {
                              const next = new Set(prev);
                              if (next.has(node.id)) next.delete(node.id);
                              else next.add(node.id);
                              return next;
                            })
                          }
                          aria-label={isExpanded ? `Collapse ${node.name}` : `Expand ${node.name}`}
                          className="mt-0.5 rounded p-0.5 text-slate-500 hover:bg-slate-200"
                        >
                          {isExpanded ? (
                            <ChevronDown className="h-4 w-4" />
                          ) : (
                            <ChevronRight className="h-4 w-4" />
                          )}
                        </button>
                      ) : (
                        <span className="w-5 shrink-0" />
                      )}

                      <Folder
                        className={`mt-0.5 h-4 w-4 shrink-0 ${
                          draft.effectiveAccessibleDraft ? 'text-blue-600' : 'text-slate-400'
                        }`}
                      />

                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`text-sm font-medium ${
                              isContextOnly ? 'text-slate-500' : 'text-slate-900'
                            }`}
                          >
                            {node.name}
                          </span>

                          {node.isRoot && (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-600">
                              Root
                            </span>
                          )}

                          {(() => {
                            const serverDraft = serverDraftMap.get(node.id);
                            const isAllSubfoldersAssigned =
                              node.isRoot &&
                              !node.directAssignment &&
                              node.effectiveState === 'NOT_ASSIGNED' &&
                              Boolean(serverDraft?.allSubfoldersAssigned);
                            const isSubfoldersCovered =
                              node.isRoot &&
                              !node.directAssignment &&
                              node.effectiveState === 'NOT_ASSIGNED' &&
                              !isAllSubfoldersAssigned &&
                              Boolean(serverDraft?.subfoldersCovered);
                            const badgeCls =
                              isAllSubfoldersAssigned || isSubfoldersCovered
                                ? 'bg-teal-50 text-teal-700 ring-teal-600/20'
                                : badge.cls;
                            const badgeLabel =
                              node.isRoot && node.directAssignment
                                ? 'ROOT ASSIGNED'
                                : isAllSubfoldersAssigned
                                  ? 'All Subfolders Assigned'
                                  : isSubfoldersCovered
                                    ? 'Subfolders Assigned'
                                    : badge.label;
                            return (
                              <span
                                className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${badgeCls}`}
                              >
                                {badgeLabel}
                              </span>
                            );
                          })()}

                          {draft.isInheritedDraft && !node.inheritedFromPath && (
                            <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-semibold text-blue-800">
                              Inherited (Pending)
                            </span>
                          )}

                          {node.globalStatus !== 'active' && (
                            <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium uppercase text-white">
                              Global: {node.globalStatus}
                            </span>
                          )}

                          {/* Pending state badges */}
                          {draft.pendingAssign && (
                            <span className="rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                              + Pending Assign
                              {draft.assignmentScope === 'folder_only' ? ' (Folder Only)' : ''}
                            </span>
                          )}
                          {draft.pendingScopeOrMountChange && (
                            <span className="rounded-full bg-blue-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                              ~ Mount/Scope Updated
                            </span>
                          )}
                          {draft.pendingRevoke && (
                            <span className="rounded-full bg-orange-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                              - Pending Revoke
                            </span>
                          )}
                          {draft.pendingRulesAdded.map((eff) => (
                            <span
                              key={`add-${eff}`}
                              className="rounded-full bg-rose-600 px-2 py-0.5 text-[10px] font-semibold text-white"
                            >
                              + Pending {RULE_LABELS[eff]}
                            </span>
                          ))}
                          {draft.pendingRulesCleared.map((eff) => (
                            <span
                              key={`clr-${eff}`}
                              className="rounded-full bg-slate-700 px-2 py-0.5 text-[10px] font-semibold text-white"
                            >
                              - Clear {RULE_LABELS[eff]}
                            </span>
                          ))}
                        </div>

                        {/* Context subtext: path, virtual mount, inheritance, blocking reason */}
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
                          {node.depth > 0 && (
                            <span className="font-mono text-slate-400">{node.repoRelPath}</span>
                          )}
                          {draft.isDirectAssigned && (
                            <span className="inline-flex items-center gap-1 text-emerald-700">
                              Mount: <code className="font-mono">/{draft.virtualMountName}</code>
                              <span>
                                (
                                {draft.assignmentScope === 'folder_only'
                                  ? 'This folder only'
                                  : 'Recursive'}
                                )
                              </span>
                              <button
                                onClick={() => openMountEditor(node)}
                                className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-slate-500 hover:bg-slate-200 hover:text-slate-800"
                                title="Edit virtual mount name or scope"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                            </span>
                          )}
                          {draft.isInheritedDraft && draft.inheritedFromPathDraft && (
                            <span className="text-blue-700">
                              Inherited from{' '}
                              <code className="font-mono">{draft.inheritedFromPathDraft}</code>
                            </span>
                          )}
                          {node.blockingReasonPath && (
                            <span className="text-rose-700">
                              Blocked at <code className="font-mono">{node.blockingReasonPath}</code>
                            </span>
                          )}
                        </div>

                        {/* Inline Mount Name & Scope Editor */}
                        {editingMountNodeId === node.id && (
                          <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-white p-2 text-xs shadow-sm">
                            <input
                              type="text"
                              value={mountNameDraft}
                              onChange={(e) => setMountNameDraft(e.target.value)}
                              placeholder="Virtual mount name"
                              className="rounded border border-slate-300 px-2 py-1 text-xs"
                            />
                            <select
                              value={mountScopeDraft}
                              onChange={(e) =>
                                setMountScopeDraft(e.target.value as AssignmentScope)
                              }
                              className="rounded border border-slate-300 px-2 py-1 text-xs"
                            >
                              <option value={node.isRoot ? 'root_recursive' : 'subfolder_recursive'}>
                                Recursive (with subfolders)
                              </option>
                              <option value="folder_only">This Folder Only</option>
                            </select>
                            <button
                              onClick={() => saveMountEdit(node)}
                              className="rounded bg-blue-700 px-2.5 py-1 font-semibold text-white hover:bg-blue-800"
                            >
                              Queue Update
                            </button>
                            <button
                              onClick={() => setEditingMountNodeId(null)}
                              className="rounded border border-slate-300 px-2 py-1 text-slate-600 hover:bg-slate-50"
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Right: Per-Row Restriction Quick Actions + Undo */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      onClick={() =>
                        applyPendingUpdate((prev) =>
                          queueRuleForNodes(prev, [node], 'hidden', 'toggle')
                        )
                      }
                      className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium ${
                        draft.draftRules.has('hidden')
                          ? 'border-slate-700 bg-slate-800 text-white'
                          : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {draft.draftRules.has('hidden') ? (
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
                      onClick={() =>
                        applyPendingUpdate((prev) =>
                          queueRuleForNodes(prev, [node], 'disabled', 'toggle')
                        )
                      }
                      className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium ${
                        draft.draftRules.has('disabled')
                          ? 'border-amber-700 bg-amber-600 text-white'
                          : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <Ban className="h-3.5 w-3.5" />
                      {draft.draftRules.has('disabled') ? 'Enable' : 'Disable'}
                    </button>

                    <button
                      onClick={() =>
                        applyPendingUpdate((prev) =>
                          queueRuleForNodes(prev, [node], 'explicit_deny', 'toggle')
                        )
                      }
                      className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium ${
                        draft.draftRules.has('explicit_deny')
                          ? 'border-rose-700 bg-rose-600 text-white'
                          : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <ShieldAlert className="h-3.5 w-3.5" />
                      {draft.draftRules.has('explicit_deny') ? 'Clear Deny' : 'Deny'}
                    </button>

                    {draft.hasPending && (
                      <button
                        onClick={() =>
                          applyPendingUpdate((prev) => clearNodePending(prev, node.id))
                        }
                        title="Undo queued changes for this folder"
                        className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100"
                      >
                        <RotateCcw className="h-3 w-3" /> Undo
                      </button>
                    )}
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
