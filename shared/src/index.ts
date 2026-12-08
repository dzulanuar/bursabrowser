export type RoleName = 'super_admin' | 'admin' | 'client';

export type AccountStatus = 'active' | 'suspended' | 'disabled' | 'locked';

export type GlobalFolderStatus = 'active' | 'hidden' | 'disabled';

export type EffectivePermissionState =
  | 'EXPLICITLY_GRANTED'
  | 'INHERITED'
  | 'EXPLICITLY_DENIED'
  | 'HIDDEN'
  | 'DISABLED'
  | 'NOT_ASSIGNED'
  | 'REVOKED';

export type AssignmentScope = 'root_recursive' | 'subfolder_recursive' | 'folder_only';

export type PermissionRuleEffect = 'explicit_deny' | 'hidden' | 'disabled' | 'revoked';

export type DownloadStatus =
  | 'requested'
  | 'started'
  | 'completed'
  | 'interrupted'
  | 'failed'
  | 'rejected';

export interface AdminCapabilities {
  canManageClients?: boolean;
  canAssignFolders?: boolean;
  canToggleFolderStatus?: boolean;
  canViewAudit?: boolean;
  canExportAudit?: boolean;
  canViewSecurityEvents?: boolean;
  scopedClientIds?: string[] | null;
}

export interface AuthenticatedUser {
  id: string;
  username: string;
  email: string;
  fullName: string;
  role: RoleName;
  status: AccountStatus;
  mustChangePassword: boolean;
  clientId: string | null;
  companyName: string | null;
  adminCapabilities: AdminCapabilities;
}

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

export interface ClientListItem {
  id: string;
  clientCode: string;
  companyName: string;
  contactPerson: string;
  email: string;
  status: AccountStatus;
  username: string;
  userId: string;
  mustChangePassword: boolean;
  failedLoginAttempts: number;
  lockedUntil: string | null;
  assignedRootCount: number;
  assignedSubfolderCount: number;
  lastLoginAt: string | null;
  lastActivityAt: string | null;
  createdAt: string;
}

export interface ClientAssignmentSummary {
  assignmentId: string;
  folderId: string;
  repoRelPath: string;
  virtualMountName: string;
  assignmentScope: AssignmentScope;
  assignedAt: string;
}

export interface ClientDetail extends ClientListItem {
  remarks: string | null;
  activeSessionCount: number;
  assignments: ClientAssignmentSummary[];
}

export interface AdminUserRecord {
  id: string;
  username: string;
  email: string;
  fullName: string;
  role: 'super_admin' | 'admin';
  status: AccountStatus;
  mustChangePassword: boolean;
  adminCapabilities: AdminCapabilities;
  lastLoginAt: string | null;
  lastActivityAt: string | null;
  activeSessionCount: number;
  createdAt: string;
}

export interface DashboardSummary {
  clients: {
    total: number;
    active: number;
    suspended: number;
    disabled: number;
    locked: number;
  };
  folders: {
    assignedRoots: number;
    assignedSubfolders: number;
    totalRegistered: number;
    totalFiles: number;
    totalStorageBytes: number;
  };
  failedLogins24h: number;
  recentDownloads: Array<{
    id: number;
    eventTime: string;
    username: string;
    fileName: string;
    status: DownloadStatus;
    bytesTransferred: number;
    clientIp: string;
  }>;
  recentLogins: Array<{
    id: number;
    eventTime: string;
    eventType: string;
    usernameAttempted: string;
    roleName: string | null;
    sourceIp: string;
  }>;
  recentAdminActions: Array<{
    seqNo: number;
    eventTime: string;
    actingUsername: string;
    action: string;
    affectedClientName: string | null;
    affectedResource: string;
    result: string;
  }>;
  recentSecurityEvents: Array<{
    id: number;
    eventTime: string;
    severity: string;
    eventType: string;
    username: string | null;
    sourceIp: string;
    targetResource: string | null;
  }>;
}

export interface FolderRegistryNode {
  id: string;
  parentId: string | null;
  repoRelPath: string;
  name: string;
  depth: number;
  isRoot: boolean;
  globalStatus: GlobalFolderStatus;
  existsOnDisk: boolean;
  lastSeenAt: string;
  activeAssignmentCount?: number;
}

export interface ClientFolderTreeNode extends FolderRegistryNode {
  effectiveState: EffectivePermissionState;
  accessible: boolean;
  directAssignment: {
    assignmentId: string;
    scope: AssignmentScope;
    virtualMountName: string;
  } | null;
  inheritedFromPath: string | null;
  activeClientRules: PermissionRuleEffect[];
  blockingReasonPath: string | null;
}

export interface PermissionMutationPayload {
  assignmentsToAdd?: Array<{
    folderId: string;
    scope: AssignmentScope;
    virtualMountName?: string;
  }>;
  assignmentsToRevoke?: string[]; // folderIds
  rulesToSet?: Array<{
    folderId: string;
    effect: PermissionRuleEffect;
    reason?: string | null;
  }>;
  rulesToClear?: Array<{
    folderId: string;
    effect?: PermissionRuleEffect; // omit to clear all client rules on folder
  }>;
}

export interface PermissionPreviewItem {
  folderId: string;
  repoRelPath: string;
  name: string;
  depth: number;
  previousState: EffectivePermissionState;
  proposedState: EffectivePermissionState;
  previousAccessible: boolean;
  proposedAccessible: boolean;
  changed: boolean;
}

export interface PhysicalFileEntry {
  name: string;
  extension: string;
  repoRelPath: string;
  size: number;
  modifiedAt: string;
  isReadyForDownload: boolean;
  inProgressReason: string | null;
}

export interface AdminBrowseResult {
  rootPath?: string;
  currentPath: string;
  folders: FolderRegistryNode[];
  files: PhysicalFileEntry[];
}

export interface VirtualMountSummary {
  mountId: string;
  mountName: string;
  scope: AssignmentScope;
}

export interface PortalTreeNode {
  mountId: string;
  name: string;
  virtualPath: string;
  fileCount: number;
  readyFileCount: number;
  children: PortalTreeNode[];
}

export interface PortalFolderEntry {
  name: string;
  virtualPath: string;
  fileCount: number;
  readyFileCount: number;
}

export interface PortalFileEntry {
  name: string;
  extension: string;
  virtualPath: string;
  mountId: string;
  size: number;
  modifiedAt: string;
  fileType: string;
  isReadyForDownload: boolean;
}

export interface PortalBrowseResponse {
  mountId: string;
  mountName: string;
  currentPath: string;
  breadcrumbs: Array<{ label: string; path: string }>;
  folders: PortalFolderEntry[];
  files: PortalFileEntry[];
  folderStats: {
    fileCount: number;
    readyFileCount: number;
    directFileCount: number;
    directReadyFileCount: number;
  };
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  sortBy: 'name' | 'size' | 'modifiedAt';
  sortDir: 'asc' | 'desc';
}

export interface BatchDownloadSelectionItem {
  mountId: string;
  path: string;
  kind: 'file' | 'folder';
}

export interface BatchDownloadInitiateRequest {
  items: BatchDownloadSelectionItem[];
  format: 'zip' | 'individual';
  archiveName?: string;
}

export interface BatchDownloadResolvedFile {
  mountId: string;
  virtualPath: string;
  archiveEntryPath: string;
  fileName: string;
  fileSize: number;
  modifiedAt: string;
  downloadSessionId?: string;
  downloadUrl?: string;
}

export interface BatchDownloadInitiateResponse {
  mode: 'zip' | 'individual';
  totalFiles: number;
  totalSize: number;
  downloadSessionId?: string;
  downloadUrl?: string;
  archiveName?: string;
  expiresAt?: string;
  files: BatchDownloadResolvedFile[];
  skippedFiles: Array<{ virtualPath: string; reason: string }>;
}

export interface PortalSearchResponse {
  query: string;
  items: PortalFileEntry[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
}

export interface PortalDownloadHistoryItem {
  id: number;
  fileName: string;
  virtualFilePath: string;
  fileSize: number | null;
  bytesTransferred: number;
  status: DownloadStatus;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface PortalDashboardResponse {
  companyName: string;
  username: string;
  mounts: VirtualMountSummary[];
  recentDownloads: PortalDownloadHistoryItem[];
}

export interface AuthLogRow {
  id: number;
  eventTime: string;
  eventType: string;
  userId: string | null;
  clientId: string | null;
  usernameAttempted: string;
  roleName: string | null;
  sourceIp: string;
  userAgent: string;
  requestId: string;
  details: Record<string, unknown>;
}

export interface DownloadLogRow {
  id: number;
  eventTime: string;
  downloadSessionId: string | null;
  clientId: string;
  username: string;
  fileName: string;
  virtualFilePath: string;
  fileSize: number | null;
  rangeHeader: string | null;
  bytesTransferred: number;
  status: DownloadStatus;
  failureReason: string | null;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  clientIp: string;
  requestId: string;
}

export interface FileActivityLogRow {
  id: number;
  eventTime: string;
  activityType: string;
  clientId: string | null;
  username: string;
  virtualPath: string | null;
  searchQuery: string | null;
  result: string;
  sourceIp: string;
  requestId: string;
  metadata: Record<string, unknown>;
}

export interface AdminAuditLogRow {
  seqNo: number;
  eventTime: string;
  actingUserId: string;
  actingUsername: string;
  actingRole: string;
  action: string;
  affectedClientId: string | null;
  affectedClientName: string | null;
  affectedResource: string;
  previousValue: unknown;
  newValue: unknown;
  sourceIp: string;
  result: string;
  requestId: string;
  prevHash: string;
  recordHash: string;
}

export interface SecurityEventRow {
  id: number;
  eventTime: string;
  severity: string;
  eventType: string;
  userId: string | null;
  clientId: string | null;
  username: string | null;
  sourceIp: string;
  targetResource: string | null;
  requestId: string;
  details: Record<string, unknown>;
}

export interface AuditChainVerification {
  valid: boolean;
  totalChecked: number;
  brokenAtSeqNo: number | null;
  reason: string | null;
}

export interface SystemSettingRow {
  key: string;
  value: unknown;
  description: string;
  updatedAt: string;
}

export interface SystemBranding {
  systemName: string;
  hasCustomImage: boolean;
  systemImageUrl: string | null;
  updatedAt: string | null;
}

export interface DeployPortsConfig {
  appPort: number;
  httpsPort: number;
  httpPort: number;
}

export interface ServerDirectoryEntry {
  name: string;
  path: string;
}

export interface ServerDirectoryBrowseResponse {
  currentPath: string | null;
  parentPath: string | null;
  platform: 'win32' | 'posix';
  directories: ServerDirectoryEntry[];
}

export interface AdminSettingsResponse {
  settings: SystemSettingRow[];
  runtime: {
    host: string;
    configuredPort: number;
    activePort: number | null;
    envRepoRoot: string;
    effectiveRepoRoot: string;
  };
}
