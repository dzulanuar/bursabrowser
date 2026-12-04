import type { Pool } from 'pg';
import type {
  AssignmentScope,
  EffectivePermissionState,
  FolderRegistryNode,
  GlobalFolderStatus,
  PermissionMutationPayload,
  PermissionPreviewItem,
  PermissionRuleEffect
} from '@bursabrowser/shared';

export interface ActiveAssignmentRecord {
  assignmentId: string;
  folderId: string;
  repoRelPath: string;
  scope: AssignmentScope;
  virtualMountName: string;
}

export interface PermissionEvaluationResult {
  accessible: boolean;
  state: EffectivePermissionState;
  directAssignment: {
    assignmentId: string;
    scope: AssignmentScope;
    virtualMountName: string;
  } | null;
  inheritedFromPath: string | null;
  activeClientRules: PermissionRuleEffect[];
  blockingReasonPath: string | null;
  clientInactive: boolean;
}

interface ClientPermissionSnapshot {
  loadedAt: number;
  clientActive: boolean;
  globalStatuses: Map<string, GlobalFolderStatus>; // lower(repo_rel_path) -> global_status
  assignments: Map<string, ActiveAssignmentRecord>; // lower(repo_rel_path) -> assignment
  clientRules: Map<string, Set<PermissionRuleEffect>>; // lower(repo_rel_path) -> client-specific rules
  globalRules: Map<string, Set<PermissionRuleEffect>>; // lower(repo_rel_path) -> global rules (client_id IS NULL)
}

const SNAPSHOT_TTL_MS = 30_000;

export function buildAncestorChain(repoRelPath: string): string[] {
  const cleaned = repoRelPath.replace(/^\/+|\/+$/g, '');
  if (!cleaned) return [];
  const parts = cleaned.split('/');
  const chain: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    chain.push(parts.slice(0, i + 1).join('/'));
  }
  return chain;
}

function getBlockingEffect(effects: Set<PermissionRuleEffect> | undefined): PermissionRuleEffect | null {
  if (!effects || effects.size === 0) return null;
  if (effects.has('disabled')) return 'disabled';
  if (effects.has('hidden')) return 'hidden';
  if (effects.has('explicit_deny')) return 'explicit_deny';
  if (effects.has('revoked')) return 'revoked';
  return null;
}

function effectToState(effect: PermissionRuleEffect): EffectivePermissionState {
  switch (effect) {
    case 'disabled':
      return 'DISABLED';
    case 'hidden':
      return 'HIDDEN';
    case 'explicit_deny':
      return 'EXPLICITLY_DENIED';
    case 'revoked':
      return 'REVOKED';
  }
}

export class PermissionEvaluationService {
  private readonly cache = new Map<string, ClientPermissionSnapshot>();

  constructor(private readonly appPool: Pool) {}

  invalidateClient(clientId: string): void {
    this.cache.delete(clientId);
  }

  invalidateAll(): void {
    this.cache.clear();
  }

  private async loadSnapshot(clientId: string): Promise<ClientPermissionSnapshot> {
    const cached = this.cache.get(clientId);
    if (cached && Date.now() - cached.loadedAt < SNAPSHOT_TTL_MS) {
      return cached;
    }

    const [clientRes, globalStatusRes, assignRes, rulesRes] = await Promise.all([
      this.appPool.query<{ status: string; deleted_at: Date | null }>(
        `SELECT status, deleted_at FROM app.clients WHERE id = $1 LIMIT 1`,
        [clientId]
      ),
      this.appPool.query<{ repo_rel_path: string; global_status: GlobalFolderStatus }>(
        `SELECT repo_rel_path, global_status
         FROM app.folder_registry
         WHERE global_status <> 'active'`
      ),
      this.appPool.query<{
        id: string;
        folder_id: string;
        repo_rel_path: string;
        assignment_scope: AssignmentScope;
        virtual_mount_name: string;
      }>(
        `SELECT a.id, a.folder_id, f.repo_rel_path, a.assignment_scope, a.virtual_mount_name
         FROM app.client_folder_assignments a
         JOIN app.folder_registry f ON f.id = a.folder_id
         WHERE a.client_id = $1 AND a.status = 'active'`,
        [clientId]
      ),
      this.appPool.query<{
        client_id: string | null;
        repo_rel_path: string;
        effect: PermissionRuleEffect;
      }>(
        `SELECT fp.client_id, f.repo_rel_path, fp.effect
         FROM app.folder_permissions fp
         JOIN app.folder_registry f ON f.id = fp.folder_id
         WHERE fp.is_active = TRUE AND (fp.client_id = $1 OR fp.client_id IS NULL)`,
        [clientId]
      )
    ]);

    const clientRow = clientRes.rows[0];
    const clientActive = Boolean(
      clientRow && !clientRow.deleted_at && clientRow.status === 'active'
    );

    const globalStatuses = new Map<string, GlobalFolderStatus>();
    for (const row of globalStatusRes.rows) {
      globalStatuses.set(row.repo_rel_path.toLowerCase(), row.global_status);
    }

    const assignments = new Map<string, ActiveAssignmentRecord>();
    for (const row of assignRes.rows) {
      assignments.set(row.repo_rel_path.toLowerCase(), {
        assignmentId: row.id,
        folderId: row.folder_id,
        repoRelPath: row.repo_rel_path,
        scope: row.assignment_scope,
        virtualMountName: row.virtual_mount_name
      });
    }

    const clientRules = new Map<string, Set<PermissionRuleEffect>>();
    const globalRules = new Map<string, Set<PermissionRuleEffect>>();

    for (const row of rulesRes.rows) {
      const key = row.repo_rel_path.toLowerCase();
      const targetMap = row.client_id ? clientRules : globalRules;
      let set = targetMap.get(key);
      if (!set) {
        set = new Set();
        targetMap.set(key, set);
      }
      set.add(row.effect);
    }

    const snapshot: ClientPermissionSnapshot = {
      loadedAt: Date.now(),
      clientActive,
      globalStatuses,
      assignments,
      clientRules,
      globalRules
    };
    this.cache.set(clientId, snapshot);
    return snapshot;
  }

  /**
   * Pure centralized permission evaluator operating on a loaded snapshot.
   */
  evaluateSnapshot(
    snapshot: ClientPermissionSnapshot,
    folderRepoRelPath: string,
    options: { ignoreClientInactive?: boolean } = {}
  ): PermissionEvaluationResult {
    const chain = buildAncestorChain(folderRepoRelPath);
    if (chain.length === 0) {
      return {
        accessible: false,
        state: 'NOT_ASSIGNED',
        directAssignment: null,
        inheritedFromPath: null,
        activeClientRules: [],
        blockingReasonPath: null,
        clientInactive: !snapshot.clientActive
      };
    }

    const targetKey = chain[chain.length - 1]!.toLowerCase();
    const directAssign = snapshot.assignments.get(targetKey) ?? null;
    const directAssignmentSummary = directAssign
      ? {
          assignmentId: directAssign.assignmentId,
          scope: directAssign.scope,
          virtualMountName: directAssign.virtualMountName
        }
      : null;
    const activeClientRules = Array.from(snapshot.clientRules.get(targetKey) ?? []);

    if (!snapshot.clientActive && !options.ignoreClientInactive) {
      return {
        accessible: false,
        state: 'NOT_ASSIGNED',
        directAssignment: directAssignmentSummary,
        inheritedFromPath: null,
        activeClientRules,
        blockingReasonPath: null,
        clientInactive: true
      };
    }

    // Step 1: Ancestor-first restriction walk (root -> target)
    // A disabled/hidden/explicitly-denied/revoked ancestor blocks all descendants.
    for (const ancestorPath of chain) {
      const key = ancestorPath.toLowerCase();

      const gStatus = snapshot.globalStatuses.get(key);
      if (gStatus === 'disabled') {
        return {
          accessible: false,
          state: 'DISABLED',
          directAssignment: directAssignmentSummary,
          inheritedFromPath: null,
          activeClientRules,
          blockingReasonPath: ancestorPath,
          clientInactive: !snapshot.clientActive
        };
      }
      if (gStatus === 'hidden') {
        return {
          accessible: false,
          state: 'HIDDEN',
          directAssignment: directAssignmentSummary,
          inheritedFromPath: null,
          activeClientRules,
          blockingReasonPath: ancestorPath,
          clientInactive: !snapshot.clientActive
        };
      }

      const gEffect = getBlockingEffect(snapshot.globalRules.get(key));
      if (gEffect) {
        return {
          accessible: false,
          state: effectToState(gEffect),
          directAssignment: directAssignmentSummary,
          inheritedFromPath: null,
          activeClientRules,
          blockingReasonPath: ancestorPath,
          clientInactive: !snapshot.clientActive
        };
      }

      const cEffect = getBlockingEffect(snapshot.clientRules.get(key));
      if (cEffect) {
        return {
          accessible: false,
          state: effectToState(cEffect),
          directAssignment: directAssignmentSummary,
          inheritedFromPath: null,
          activeClientRules,
          blockingReasonPath: ancestorPath,
          clientInactive: !snapshot.clientActive
        };
      }
    }

    // Step 2: Grant walk (target -> root)
    if (directAssign) {
      return {
        accessible: true,
        state: 'EXPLICITLY_GRANTED',
        directAssignment: directAssignmentSummary,
        inheritedFromPath: null,
        activeClientRules,
        blockingReasonPath: null,
        clientInactive: !snapshot.clientActive
      };
    }

    for (let i = chain.length - 2; i >= 0; i--) {
      const ancestorPath = chain[i]!;
      const ancestorAssign = snapshot.assignments.get(ancestorPath.toLowerCase());
      if (
        ancestorAssign &&
        (ancestorAssign.scope === 'root_recursive' ||
          ancestorAssign.scope === 'subfolder_recursive')
      ) {
        return {
          accessible: true,
          state: 'INHERITED',
          directAssignment: null,
          inheritedFromPath: ancestorPath,
          activeClientRules,
          blockingReasonPath: null,
          clientInactive: !snapshot.clientActive
        };
      }
    }

    // Step 3: Default-deny
    return {
      accessible: false,
      state: 'NOT_ASSIGNED',
      directAssignment: null,
      inheritedFromPath: null,
      activeClientRules,
      blockingReasonPath: null,
      clientInactive: !snapshot.clientActive
    };
  }

  async evaluateFolder(
    clientId: string,
    folderRepoRelPath: string
  ): Promise<PermissionEvaluationResult> {
    const snapshot = await this.loadSnapshot(clientId);
    return this.evaluateSnapshot(snapshot, folderRepoRelPath);
  }

  /**
   * Evaluates a file path by evaluating its containing folder.
   * Files sitting directly at repository root (without an assigned parent folder) are denied.
   */
  async evaluateFile(
    clientId: string,
    fileRepoRelPath: string
  ): Promise<PermissionEvaluationResult> {
    const cleaned = fileRepoRelPath.replace(/^\/+|\/+$/g, '');
    const lastSlash = cleaned.lastIndexOf('/');
    if (lastSlash <= 0) {
      return {
        accessible: false,
        state: 'NOT_ASSIGNED',
        directAssignment: null,
        inheritedFromPath: null,
        activeClientRules: [],
        blockingReasonPath: null,
        clientInactive: false
      };
    }
    const parentFolder = cleaned.slice(0, lastSlash);
    return this.evaluateFolder(clientId, parentFolder);
  }

  async getActiveAssignments(clientId: string): Promise<ActiveAssignmentRecord[]> {
    const snapshot = await this.loadSnapshot(clientId);
    if (!snapshot.clientActive) return [];
    return Array.from(snapshot.assignments.values()).sort((a, b) =>
      a.virtualMountName.localeCompare(b.virtualMountName)
    );
  }

  async evaluateAllFoldersForAdminView(
    clientId: string,
    folders: FolderRegistryNode[]
  ): Promise<Map<string, PermissionEvaluationResult>> {
    this.invalidateClient(clientId);
    const snapshot = await this.loadSnapshot(clientId);
    const map = new Map<string, PermissionEvaluationResult>();
    for (const folder of folders) {
      map.set(
        folder.id,
        this.evaluateSnapshot(snapshot, folder.repoRelPath, { ignoreClientInactive: true })
      );
    }
    return map;
  }

  /**
   * Simulates proposed assignment and rule changes in memory without persisting to DB,
   * returning exact before/after permission states across the entire folder hierarchy.
   */
  async simulate(
    clientId: string,
    folders: FolderRegistryNode[],
    mutations: PermissionMutationPayload
  ): Promise<PermissionPreviewItem[]> {
    this.invalidateClient(clientId);
    const base = await this.loadSnapshot(clientId);

    const folderById = new Map<string, FolderRegistryNode>();
    for (const f of folders) {
      folderById.set(f.id, f);
    }

    // Clone snapshot for simulation
    const proposed: ClientPermissionSnapshot = {
      loadedAt: base.loadedAt,
      clientActive: base.clientActive,
      globalStatuses: new Map(base.globalStatuses),
      assignments: new Map(base.assignments),
      clientRules: new Map(
        Array.from(base.clientRules.entries()).map(([k, set]) => [k, new Set(set)])
      ),
      globalRules: new Map(
        Array.from(base.globalRules.entries()).map(([k, set]) => [k, new Set(set)])
      )
    };

    for (const folderId of mutations.assignmentsToRevoke ?? []) {
      const f = folderById.get(folderId);
      if (!f) continue;
      proposed.assignments.delete(f.repoRelPath.toLowerCase());
    }

    for (const add of mutations.assignmentsToAdd ?? []) {
      const f = folderById.get(add.folderId);
      if (!f) continue;
      const key = f.repoRelPath.toLowerCase();
      proposed.assignments.set(key, {
        assignmentId: 'preview',
        folderId: f.id,
        repoRelPath: f.repoRelPath,
        scope: add.scope,
        virtualMountName: add.virtualMountName?.trim() || f.name
      });
      // Assigning explicitly clears any prior 'revoked' rule on that folder
      proposed.clientRules.get(key)?.delete('revoked');
    }

    for (const clear of mutations.rulesToClear ?? []) {
      const f = folderById.get(clear.folderId);
      if (!f) continue;
      const key = f.repoRelPath.toLowerCase();
      if (clear.effect) {
        proposed.clientRules.get(key)?.delete(clear.effect);
      } else {
        proposed.clientRules.delete(key);
      }
    }

    for (const rule of mutations.rulesToSet ?? []) {
      const f = folderById.get(rule.folderId);
      if (!f) continue;
      const key = f.repoRelPath.toLowerCase();
      let set = proposed.clientRules.get(key);
      if (!set) {
        set = new Set();
        proposed.clientRules.set(key, set);
      }
      set.add(rule.effect);
      if (rule.effect === 'revoked') {
        proposed.assignments.delete(key);
      }
    }

    return folders.map((f) => {
      const prevEval = this.evaluateSnapshot(base, f.repoRelPath, { ignoreClientInactive: true });
      const nextEval = this.evaluateSnapshot(proposed, f.repoRelPath, {
        ignoreClientInactive: true
      });
      return {
        folderId: f.id,
        repoRelPath: f.repoRelPath,
        name: f.name,
        depth: f.depth,
        previousState: prevEval.state,
        proposedState: nextEval.state,
        previousAccessible: prevEval.accessible,
        proposedAccessible: nextEval.accessible,
        changed:
          prevEval.state !== nextEval.state || prevEval.accessible !== nextEval.accessible
      };
    });
  }
}
