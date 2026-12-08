import type {
  AssignmentScope,
  ClientFolderTreeNode,
  PermissionMutationPayload,
  PermissionRuleEffect
} from '@bursabrowser/shared';

export type TreeFilterMode = 'all' | 'assigned' | 'direct_assigned' | 'not_assigned' | 'restricted';

export interface DraftNodeState {
  isDirectAssigned: boolean;
  isInheritedDraft: boolean;
  inheritedFromPathDraft: string | null;
  assignmentScope: AssignmentScope;
  virtualMountName: string;
  draftRules: Set<PermissionRuleEffect>;
  pendingAssign: boolean;
  pendingRevoke: boolean;
  pendingScopeOrMountChange: boolean;
  pendingRulesAdded: PermissionRuleEffect[];
  pendingRulesCleared: PermissionRuleEffect[];
  hasPending: boolean;
  effectiveAccessibleDraft: boolean;
  isRestrictedDraft: boolean;
  hasSubfolders: boolean;
  allSubfoldersAssigned: boolean;
  subfoldersCovered: boolean;
}

export interface FlattenedTreeItem {
  node: ClientFolderTreeNode;
  draft: DraftNodeState;
  hasChildren: boolean;
  isContextOnly: boolean;
}

const ALL_RULE_EFFECTS: PermissionRuleEffect[] = ['hidden', 'disabled', 'explicit_deny', 'revoked'];

export function defaultScopeForNode(node: ClientFolderTreeNode): AssignmentScope {
  return node.isRoot ? 'root_recursive' : 'subfolder_recursive';
}

function getLocalDraftParts(
  node: ClientFolderTreeNode,
  pending: PermissionMutationPayload
) {
  const addEntry = (pending.assignmentsToAdd ?? []).find((a) => a.folderId === node.id);
  const isRevokedQueued = (pending.assignmentsToRevoke ?? []).includes(node.id);
  const serverDirect = node.directAssignment;

  const pendingAssign = Boolean(addEntry) && !serverDirect;
  const pendingRevoke = Boolean(isRevokedQueued) && Boolean(serverDirect);
  const pendingScopeOrMountChange = Boolean(addEntry) && Boolean(serverDirect);

  const isDirectAssigned = Boolean(addEntry) || (Boolean(serverDirect) && !isRevokedQueued);
  const assignmentScope: AssignmentScope =
    addEntry?.scope ?? serverDirect?.scope ?? defaultScopeForNode(node);
  const virtualMountName =
    addEntry?.virtualMountName?.trim() || serverDirect?.virtualMountName || node.name;

  const serverRules = new Set(node.activeClientRules);
  const draftRules = new Set(node.activeClientRules);

  for (const clear of pending.rulesToClear ?? []) {
    if (clear.folderId !== node.id) continue;
    if (clear.effect) {
      draftRules.delete(clear.effect);
    } else {
      draftRules.clear();
    }
  }

  for (const rule of pending.rulesToSet ?? []) {
    if (rule.folderId !== node.id) continue;
    draftRules.add(rule.effect);
  }

  const pendingRulesAdded = ALL_RULE_EFFECTS.filter(
    (e) => draftRules.has(e) && !serverRules.has(e)
  );
  const pendingRulesCleared = ALL_RULE_EFFECTS.filter(
    (e) => !draftRules.has(e) && serverRules.has(e)
  );

  const hasPending =
    pendingAssign ||
    pendingRevoke ||
    pendingScopeOrMountChange ||
    pendingRulesAdded.length > 0 ||
    pendingRulesCleared.length > 0;

  return {
    isDirectAssigned,
    assignmentScope,
    virtualMountName,
    draftRules,
    pendingAssign,
    pendingRevoke,
    pendingScopeOrMountChange,
    pendingRulesAdded,
    pendingRulesCleared,
    hasPending
  };
}

/**
 * Evaluates full draft state across the whole folder hierarchy (depth-ordered),
 * accurately propagating pending parent assignments, revocations, and restrictions.
 */
export function computeDraftMap(
  tree: ClientFolderTreeNode[],
  pending: PermissionMutationPayload
): Map<string, DraftNodeState> {
  const sorted = [...tree].sort((a, b) => a.depth - b.depth);
  const byId = new Map(tree.map((n) => [n.id, n]));
  const result = new Map<string, DraftNodeState>();

  for (const node of sorted) {
    const local = getLocalDraftParts(node, pending);

    // Check ancestor chain from root -> parent
    const ancestors: ClientFolderTreeNode[] = [];
    let curId = node.parentId;
    while (curId) {
      const anc = byId.get(curId);
      if (!anc) break;
      ancestors.unshift(anc);
      curId = anc.parentId;
    }

    let blockedByAncestor = node.globalStatus !== 'active';
    let clearedInChain = local.pendingRulesCleared.length > 0;
    for (const anc of ancestors) {
      const ancDraft = result.get(anc.id);
      if (ancDraft && ancDraft.pendingRulesCleared.length > 0) {
        clearedInChain = true;
      }
      const ancBlocked =
        anc.globalStatus !== 'active' ||
        (ancDraft
          ? ancDraft.draftRules.has('hidden') ||
            ancDraft.draftRules.has('disabled') ||
            ancDraft.draftRules.has('explicit_deny') ||
            ancDraft.draftRules.has('revoked')
          : false);
      if (ancBlocked) {
        blockedByAncestor = true;
      }
    }

    const blockedLocally =
      local.draftRules.has('hidden') ||
      local.draftRules.has('disabled') ||
      local.draftRules.has('explicit_deny') ||
      local.draftRules.has('revoked');

    const isServerRestrictedState =
      node.effectiveState === 'HIDDEN' ||
      node.effectiveState === 'DISABLED' ||
      node.effectiveState === 'EXPLICITLY_DENIED' ||
      node.effectiveState === 'REVOKED';

    const isRestrictedDraft =
      blockedByAncestor ||
      blockedLocally ||
      (!clearedInChain && isServerRestrictedState);

    // Nearest recursive ancestor grant
    let inheritedFromPathDraft: string | null = null;
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const anc = ancestors[i]!;
      const ancDraft = result.get(anc.id);
      if (
        ancDraft?.isDirectAssigned &&
        (ancDraft.assignmentScope === 'root_recursive' ||
          ancDraft.assignmentScope === 'subfolder_recursive')
      ) {
        inheritedFromPathDraft = anc.repoRelPath;
        break;
      }
    }

    const isInheritedDraft =
      !blockedByAncestor &&
      !blockedLocally &&
      !local.isDirectAssigned &&
      Boolean(inheritedFromPathDraft);

    const effectiveAccessibleDraft =
      !blockedByAncestor &&
      !blockedLocally &&
      (local.isDirectAssigned || Boolean(inheritedFromPathDraft));

    result.set(node.id, {
      ...local,
      isInheritedDraft,
      inheritedFromPathDraft,
      effectiveAccessibleDraft,
      isRestrictedDraft,
      hasSubfolders: false,
      allSubfoldersAssigned: false,
      subfoldersCovered: false
    });
  }

  // Evaluate subfolder coverage bottom-up so any folder whose subfolders are all
  // assigned (or covered without unassigned descendants) is not listed as Not Assigned.
  const childrenByParentId = new Map<string, ClientFolderTreeNode[]>();
  for (const node of tree) {
    if (node.parentId) {
      const list = childrenByParentId.get(node.parentId) ?? [];
      list.push(node);
      childrenByParentId.set(node.parentId, list);
    }
  }

  const subtreeInfo = new Map<
    string,
    { hasAssignedDescendant: boolean; hasUnassignedDescendant: boolean }
  >();

  for (let i = sorted.length - 1; i >= 0; i--) {
    const node = sorted[i]!;
    const draft = result.get(node.id)!;
    const kids = childrenByParentId.get(node.id) ?? [];

    const isNodeAssigned = draft.effectiveAccessibleDraft || draft.isDirectAssigned;
    const isNodeLocallyUnassigned =
      !isNodeAssigned &&
      !draft.isRestrictedDraft &&
      draft.draftRules.size === 0 &&
      node.globalStatus === 'active';

    if (kids.length === 0) {
      subtreeInfo.set(node.id, {
        hasAssignedDescendant: isNodeAssigned,
        hasUnassignedDescendant: isNodeLocallyUnassigned
      });
      continue;
    }

    draft.hasSubfolders = true;

    let anyKidHasAssigned = false;
    let anyKidHasUnassigned = false;
    let everyKidStrictlyAssigned = true;

    for (const kid of kids) {
      const kidDraft = result.get(kid.id)!;
      const kidInfo = subtreeInfo.get(kid.id)!;
      const kidAssigned = kidDraft.effectiveAccessibleDraft || kidDraft.isDirectAssigned;

      if (kidInfo.hasAssignedDescendant) anyKidHasAssigned = true;
      if (kidInfo.hasUnassignedDescendant) anyKidHasUnassigned = true;

      if (
        !(kidAssigned || kidDraft.allSubfoldersAssigned) ||
        kidInfo.hasUnassignedDescendant ||
        kidDraft.isRestrictedDraft
      ) {
        everyKidStrictlyAssigned = false;
      }
    }

    const subfoldersCovered = anyKidHasAssigned && !anyKidHasUnassigned;
    draft.subfoldersCovered = subfoldersCovered;
    draft.allSubfoldersAssigned = everyKidStrictlyAssigned && anyKidHasAssigned;

    subtreeInfo.set(node.id, {
      hasAssignedDescendant: isNodeAssigned || anyKidHasAssigned,
      hasUnassignedDescendant:
        anyKidHasUnassigned || (isNodeLocallyUnassigned && !subfoldersCovered)
    });
  }

  return result;
}

export function getDraftNodeState(
  node: ClientFolderTreeNode,
  pending: PermissionMutationPayload
): DraftNodeState {
  const local = getLocalDraftParts(node, pending);
  const blockedLocally =
    local.draftRules.has('hidden') ||
    local.draftRules.has('disabled') ||
    local.draftRules.has('explicit_deny') ||
    local.draftRules.has('revoked');
  const isInheritedDraft =
    node.globalStatus === 'active' &&
    !blockedLocally &&
    !local.isDirectAssigned &&
    node.accessible &&
    !local.pendingRevoke;

  return {
    ...local,
    isInheritedDraft,
    inheritedFromPathDraft: node.inheritedFromPath,
    effectiveAccessibleDraft:
      node.globalStatus === 'active' &&
      !blockedLocally &&
      (local.isDirectAssigned || isInheritedDraft),
    isRestrictedDraft:
      node.globalStatus !== 'active' ||
      blockedLocally ||
      (local.pendingRulesCleared.length === 0 &&
        (node.effectiveState === 'HIDDEN' ||
          node.effectiveState === 'DISABLED' ||
          node.effectiveState === 'EXPLICITLY_DENIED' ||
          node.effectiveState === 'REVOKED')),
    hasSubfolders: false,
    allSubfoldersAssigned: false,
    subfoldersCovered: false
  };
}

export function countPendingChanges(
  tree: ClientFolderTreeNode[],
  pending: PermissionMutationPayload
): { totalRows: number; assigns: number; revokes: number; ruleChanges: number } {
  let totalRows = 0;
  let assigns = 0;
  let revokes = 0;
  let ruleChanges = 0;

  for (const node of tree) {
    const d = getLocalDraftParts(node, pending);
    if (!d.hasPending) continue;
    totalRows += 1;
    if (d.pendingAssign || d.pendingScopeOrMountChange) assigns += 1;
    if (d.pendingRevoke) revokes += 1;
    if (d.pendingRulesAdded.length > 0 || d.pendingRulesCleared.length > 0) ruleChanges += 1;
  }

  return { totalRows, assigns, revokes, ruleChanges };
}

export function clearNodePending(
  prev: PermissionMutationPayload,
  folderId: string
): PermissionMutationPayload {
  return {
    assignmentsToAdd: (prev.assignmentsToAdd ?? []).filter((a) => a.folderId !== folderId),
    assignmentsToRevoke: (prev.assignmentsToRevoke ?? []).filter((id) => id !== folderId),
    rulesToSet: (prev.rulesToSet ?? []).filter((r) => r.folderId !== folderId),
    rulesToClear: (prev.rulesToClear ?? []).filter((c) => c.folderId !== folderId)
  };
}

export function queueAssignForNodes(
  prev: PermissionMutationPayload,
  nodes: ClientFolderTreeNode[],
  options: { scopeOverride?: AssignmentScope; virtualMountName?: string } = {}
): PermissionMutationPayload {
  const next: PermissionMutationPayload = {
    assignmentsToAdd: [...(prev.assignmentsToAdd ?? [])],
    assignmentsToRevoke: [...(prev.assignmentsToRevoke ?? [])],
    rulesToSet: [...(prev.rulesToSet ?? [])],
    rulesToClear: [...(prev.rulesToClear ?? [])]
  };

  for (const node of nodes) {
    const targetScope: AssignmentScope =
      options.scopeOverride === 'folder_only'
        ? 'folder_only'
        : node.isRoot
          ? 'root_recursive'
          : (options.scopeOverride ?? 'subfolder_recursive');
    const targetMount =
      options.virtualMountName?.trim() || node.directAssignment?.virtualMountName || node.name;

    next.assignmentsToAdd = (next.assignmentsToAdd ?? []).filter((a) => a.folderId !== node.id);
    next.assignmentsToRevoke = (next.assignmentsToRevoke ?? []).filter((id) => id !== node.id);
    next.rulesToSet = (next.rulesToSet ?? []).filter(
      (r) => !(r.folderId === node.id && r.effect === 'revoked')
    );

    if (node.activeClientRules.includes('revoked')) {
      const hasClearRevoked = (next.rulesToClear ?? []).some(
        (c) => c.folderId === node.id && c.effect === 'revoked'
      );
      if (!hasClearRevoked) {
        next.rulesToClear = [
          ...(next.rulesToClear ?? []),
          { folderId: node.id, effect: 'revoked' }
        ];
      }
    }

    const matchesExistingServer =
      node.directAssignment &&
      node.directAssignment.scope === targetScope &&
      node.directAssignment.virtualMountName === targetMount;

    if (!matchesExistingServer) {
      next.assignmentsToAdd.push({
        folderId: node.id,
        scope: targetScope,
        ...(options.virtualMountName?.trim() ? { virtualMountName: targetMount } : {})
      });
    }
  }

  return next;
}

export function queueRevokeForNodes(
  prev: PermissionMutationPayload,
  nodes: ClientFolderTreeNode[],
  draftMap?: Map<string, DraftNodeState>
): PermissionMutationPayload {
  const next: PermissionMutationPayload = {
    assignmentsToAdd: [...(prev.assignmentsToAdd ?? [])],
    assignmentsToRevoke: [...(prev.assignmentsToRevoke ?? [])],
    rulesToSet: [...(prev.rulesToSet ?? [])],
    rulesToClear: [...(prev.rulesToClear ?? [])]
  };

  for (const node of nodes) {
    next.assignmentsToAdd = (next.assignmentsToAdd ?? []).filter((a) => a.folderId !== node.id);
    next.rulesToClear = (next.rulesToClear ?? []).filter(
      (c) => !(c.folderId === node.id && c.effect === 'revoked')
    );

    if (node.directAssignment) {
      if (!(next.assignmentsToRevoke ?? []).includes(node.id)) {
        next.assignmentsToRevoke!.push(node.id);
      }
    }

    const draft = draftMap?.get(node.id);
    const inheritsFromAncestor = Boolean(
      draft ? draft.inheritedFromPathDraft : node.inheritedFromPath
    );

    if (!node.isRoot && inheritsFromAncestor && !node.activeClientRules.includes('revoked')) {
      const alreadySet = (next.rulesToSet ?? []).some(
        (r) => r.folderId === node.id && r.effect === 'revoked'
      );
      if (!alreadySet) {
        next.rulesToSet!.push({ folderId: node.id, effect: 'revoked' });
      }
    }
  }

  return next;
}

export function queueRuleForNodes(
  prev: PermissionMutationPayload,
  nodes: ClientFolderTreeNode[],
  effect: PermissionRuleEffect,
  mode: 'set' | 'clear' | 'toggle'
): PermissionMutationPayload {
  const next: PermissionMutationPayload = {
    assignmentsToAdd: [...(prev.assignmentsToAdd ?? [])],
    assignmentsToRevoke: [...(prev.assignmentsToRevoke ?? [])],
    rulesToSet: [...(prev.rulesToSet ?? [])],
    rulesToClear: [...(prev.rulesToClear ?? [])]
  };

  for (const node of nodes) {
    const local = getLocalDraftParts(node, next);
    const shouldSet =
      mode === 'set' ? true : mode === 'clear' ? false : !local.draftRules.has(effect);

    next.rulesToSet = (next.rulesToSet ?? []).filter(
      (r) => !(r.folderId === node.id && r.effect === effect)
    );
    next.rulesToClear = (next.rulesToClear ?? []).filter(
      (c) => !(c.folderId === node.id && c.effect === effect)
    );

    const activeOnServer = node.activeClientRules.includes(effect);
    if (shouldSet && !activeOnServer) {
      next.rulesToSet.push({ folderId: node.id, effect });
    } else if (!shouldSet && activeOnServer) {
      next.rulesToClear.push({ folderId: node.id, effect });
    }
  }

  return next;
}

export function matchesFilter(
  node: ClientFolderTreeNode,
  draft: DraftNodeState,
  filterMode: TreeFilterMode
): boolean {
  switch (filterMode) {
    case 'all':
      return true;
    case 'assigned':
      return draft.effectiveAccessibleDraft || draft.isDirectAssigned;
    case 'direct_assigned':
      return draft.isDirectAssigned;
    case 'not_assigned':
      return (
        !draft.isDirectAssigned &&
        !draft.effectiveAccessibleDraft &&
        !(node.isRoot && draft.hasSubfolders) &&
        !draft.allSubfoldersAssigned &&
        !draft.subfoldersCovered &&
        !draft.isRestrictedDraft &&
        draft.draftRules.size === 0 &&
        node.globalStatus === 'active'
      );
    case 'restricted':
      return draft.isRestrictedDraft;
  }
}

export function getMatchingAncestorIds(params: {
  tree: ClientFolderTreeNode[];
  draftMap: Map<string, DraftNodeState>;
  filterMode: TreeFilterMode;
  searchQuery: string;
}): Set<string> {
  const { tree, draftMap, filterMode, searchQuery } = params;
  const q = searchQuery.trim().toLowerCase();
  const isSearching = q.length > 0;
  const byId = new Map(tree.map((n) => [n.id, n]));
  const ancestors = new Set<string>();

  for (const node of tree) {
    const draft = draftMap.get(node.id)!;
    const filterOk = matchesFilter(node, draft, filterMode);
    const searchOk =
      !isSearching ||
      node.name.toLowerCase().includes(q) ||
      node.repoRelPath.toLowerCase().includes(q);
    if (filterOk && searchOk) {
      let cur = node.parentId;
      while (cur) {
        ancestors.add(cur);
        cur = byId.get(cur)?.parentId ?? null;
      }
    }
  }
  return ancestors;
}

export function buildVisibleTreeItems(params: {
  tree: ClientFolderTreeNode[];
  childrenMap: Map<string | null, ClientFolderTreeNode[]>;
  expanded: Set<string>;
  draftMap: Map<string, DraftNodeState>;
  filterMode: TreeFilterMode;
  searchQuery: string;
}): FlattenedTreeItem[] {
  const { tree, childrenMap, expanded, draftMap, filterMode, searchQuery } = params;
  const q = searchQuery.trim().toLowerCase();
  const isSearching = q.length > 0;
  const isFiltered = filterMode !== 'all';

  const byId = new Map<string, ClientFolderTreeNode>();
  for (const node of tree) {
    byId.set(node.id, node);
  }

  const directMatchIds = new Set<string>();
  const includedIds = new Set<string>();

  if (isSearching || isFiltered) {
    for (const node of tree) {
      const draft = draftMap.get(node.id)!;
      const filterOk = matchesFilter(node, draft, filterMode);
      const searchOk =
        !isSearching ||
        node.name.toLowerCase().includes(q) ||
        node.repoRelPath.toLowerCase().includes(q);

      if (filterOk && searchOk) {
        directMatchIds.add(node.id);
        includedIds.add(node.id);
        let curParentId = node.parentId;
        while (curParentId) {
          includedIds.add(curParentId);
          curParentId = byId.get(curParentId)?.parentId ?? null;
        }
      }
    }
  }

  const out: FlattenedTreeItem[] = [];
  const walk = (parentId: string | null) => {
    const children = childrenMap.get(parentId) ?? [];
    for (const node of children) {
      if ((isSearching || isFiltered) && !includedIds.has(node.id)) {
        continue;
      }
      const nodeChildren = childrenMap.get(node.id) ?? [];
      const visibleChildrenCount =
        isSearching || isFiltered
          ? nodeChildren.filter((c) => includedIds.has(c.id)).length
          : nodeChildren.length;
      const hasChildren = visibleChildrenCount > 0;
      const draft = draftMap.get(node.id)!;
      const isContextOnly = (isSearching || isFiltered) && !directMatchIds.has(node.id);

      out.push({
        node,
        draft,
        hasChildren,
        isContextOnly
      });

      if (hasChildren && expanded.has(node.id)) {
        walk(node.id);
      }
    }
  };

  walk(null);
  return out;
}

export function getAncestorIdsForAssigned(
  tree: ClientFolderTreeNode[],
  draftMap: Map<string, DraftNodeState>
): Set<string> {
  const byId = new Map(tree.map((n) => [n.id, n]));
  const expanded = new Set<string>();
  for (const node of tree) {
    const draft = draftMap.get(node.id);
    if (draft && (draft.effectiveAccessibleDraft || draft.isDirectAssigned)) {
      let cur = node.parentId;
      while (cur) {
        expanded.add(cur);
        cur = byId.get(cur)?.parentId ?? null;
      }
    }
  }
  return expanded;
}
