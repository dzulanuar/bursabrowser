import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  ChevronRight,
  Download,
  FileText,
  Folder,
  History,
  Info,
  KeyRound,
  LogOut,
  RefreshCw,
  Search,
  ShieldCheck,
  X
} from 'lucide-react';
import type {
  AuthenticatedUser,
  PortalBrowseResponse,
  PortalDashboardResponse,
  PortalDownloadHistoryItem,
  PortalFileEntry,
  PortalSearchResponse,
  PortalTreeNode
} from '@bursabrowser/shared';
import {
  apiRequest,
  ApiClientError,
  formatMalaysiaTime,
  setCsrfToken
} from '../../api/client';

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]}`;
}

interface ActiveDownloadProgress {
  fileName: string;
  received: number;
  total: number;
  status: 'downloading' | 'completed' | 'error';
  message?: string;
}

export function ClientPortalPage({
  user,
  onLogout
}: {
  user: AuthenticatedUser;
  onLogout: () => void;
}) {
  const [viewMode, setViewMode] = useState<'browser' | 'history'>('browser');
  const [dashboard, setDashboard] = useState<PortalDashboardResponse | null>(null);
  const [tree, setTree] = useState<PortalTreeNode[]>([]);
  const [selectedMountId, setSelectedMountId] = useState<string>('');
  const [currentPath, setCurrentPath] = useState<string>('');
  const [browseData, setBrowseData] = useState<PortalBrowseResponse | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PortalSearchResponse | null>(null);
  const [sortBy, setSortBy] = useState<'name' | 'size' | 'modifiedAt'>('name');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const [selectedFile, setSelectedFile] = useState<PortalFileEntry | null>(null);
  const [history, setHistory] = useState<PortalDownloadHistoryItem[]>([]);
  const [progress, setProgress] = useState<ActiveDownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showPwModal, setShowPwModal] = useState(false);

  const loadInit = useCallback(async () => {
    setError(null);
    try {
      const [dashRes, treeRes] = await Promise.all([
        apiRequest<PortalDashboardResponse>('/api/v1/portal/dashboard'),
        apiRequest<{ tree: PortalTreeNode[] }>('/api/v1/portal/tree')
      ]);
      setDashboard(dashRes);
      setTree(treeRes.tree);
      if (dashRes.mounts[0] && !selectedMountId) {
        setSelectedMountId(dashRes.mounts[0].mountId);
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to load portal.');
    }
  }, [selectedMountId]);

  useEffect(() => {
    void loadInit();
  }, [loadInit]);

  const loadBrowse = useCallback(async () => {
    if (!selectedMountId) return;
    setError(null);
    try {
      const qs = new URLSearchParams({
        mountId: selectedMountId,
        path: currentPath,
        page: String(page),
        pageSize: '25',
        sortBy,
        sortDir
      });
      const res = await apiRequest<PortalBrowseResponse>(
        `/api/v1/portal/browse?${qs.toString()}`
      );
      setBrowseData(res);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Unable to open folder.');
    }
  }, [selectedMountId, currentPath, page, sortBy, sortDir]);

  useEffect(() => {
    if (viewMode === 'browser' && !searchResults) {
      void loadBrowse();
    }
  }, [viewMode, searchResults, loadBrowse]);

  const loadHistory = useCallback(async () => {
    try {
      const res = await apiRequest<{ items: PortalDownloadHistoryItem[] }>(
        '/api/v1/portal/downloads/history?page=1&pageSize=50'
      );
      setHistory(res.items);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to load download history.');
    }
  }, []);

  useEffect(() => {
    if (viewMode === 'history') {
      void loadHistory();
    }
  }, [viewMode, loadHistory]);

  const handleSearch = async (e: FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) {
      setSearchResults(null);
      return;
    }
    setError(null);
    try {
      const qs = new URLSearchParams({ q: searchQuery.trim(), page: '1', pageSize: '50' });
      const res = await apiRequest<PortalSearchResponse>(
        `/api/v1/portal/search?${qs.toString()}`
      );
      setSearchResults(res);
      setViewMode('browser');
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Search failed.');
    }
  };

  const inspectFile = async (file: PortalFileEntry) => {
    try {
      const qs = new URLSearchParams({ mountId: file.mountId, path: file.virtualPath });
      const res = await apiRequest<{ file: PortalFileEntry }>(
        `/api/v1/portal/files/details?${qs.toString()}`
      );
      setSelectedFile(res.file);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to load file details.');
    }
  };

  const startDownload = async (file: PortalFileEntry) => {
    setError(null);
    try {
      const init = await apiRequest<{
        downloadSessionId: string;
        downloadUrl: string;
        fileName: string;
        fileSize: number;
      }>('/api/v1/portal/downloads/initiate', {
        method: 'POST',
        body: JSON.stringify({ mountId: file.mountId, path: file.virtualPath })
      });

      // Stream natively via browser navigation for very large files (>250 MB) to avoid client RAM buffering
      if (init.fileSize > 250 * 1024 * 1024) {
        window.location.assign(init.downloadUrl);
        return;
      }

      setProgress({
        fileName: init.fileName,
        received: 0,
        total: init.fileSize,
        status: 'downloading'
      });

      const response = await fetch(init.downloadUrl, { credentials: 'include' });
      if (!response.ok || !response.body) {
        throw new Error(`Download failed (${response.status})`);
      }

      const reader = response.body.getReader();
      const chunks: BlobPart[] = [];
      let received = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          setProgress({
            fileName: init.fileName,
            received,
            total: init.fileSize,
            status: 'downloading'
          });
        }
      }

      const blob = new Blob(chunks);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = init.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      setProgress({
        fileName: init.fileName,
        received,
        total: init.fileSize,
        status: 'completed'
      });
    } catch (err) {
      const message =
        err instanceof ApiClientError || err instanceof Error
          ? err.message
          : 'Download failed.';
      setError(message);
      setProgress((prev) => (prev ? { ...prev, status: 'error', message } : null));
    }
  };

  const openFolder = (mountId: string, subPath: string) => {
    setSearchResults(null);
    setViewMode('browser');
    setSelectedMountId(mountId);
    setCurrentPath(subPath);
    setPage(1);
  };

  const toggleSort = (col: 'name' | 'size' | 'modifiedAt') => {
    if (sortBy === col) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(col);
      setSortDir('asc');
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-700 text-white">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <div className="text-base font-bold text-slate-900">BursaBrowser</div>
              <div className="text-xs text-slate-500">
                Welcome, {dashboard?.companyName ?? user.companyName ?? user.fullName} (@
                {user.username})
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setViewMode(viewMode === 'browser' ? 'history' : 'browser')}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                viewMode === 'history'
                  ? 'border-blue-600 bg-blue-50 text-blue-700'
                  : 'border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <History className="h-3.5 w-3.5" /> Download History
            </button>
            <button
              onClick={() => setShowPwModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <KeyRound className="h-3.5 w-3.5" /> Change Password
            </button>
            <button
              onClick={onLogout}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
            >
              <LogOut className="h-3.5 w-3.5" /> Sign Out
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-6 px-6 py-6 lg:flex-row">
        <aside className="w-full lg:w-64 shrink-0 space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                Authorized Folders
              </span>
              <button
                onClick={() => void loadInit()}
                className="text-slate-400 hover:text-slate-700"
                title="Refresh tree"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            </div>
            {tree.length === 0 ? (
              <p className="text-xs text-slate-400 py-2">No folders assigned yet.</p>
            ) : (
              <div className="space-y-1">
                {tree.map((node) => (
                  <SidebarTreeBranch
                    key={`${node.mountId}:${node.virtualPath}`}
                    node={node}
                    selectedMountId={selectedMountId}
                    currentPath={currentPath}
                    onSelect={openFolder}
                  />
                ))}
              </div>
            )}
          </div>
        </aside>

        <main className="flex-1 min-w-0 space-y-4">
          {error && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
              {error}
            </div>
          )}

          {progress && (
            <div className="rounded-xl border border-blue-200 bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-xs font-medium">
                <span className="text-slate-800">
                  {progress.status === 'completed'
                    ? `Downloaded: ${progress.fileName}`
                    : progress.status === 'error'
                      ? `Failed: ${progress.fileName}`
                      : `Downloading: ${progress.fileName}`}
                </span>
                <span className="text-slate-500">
                  {formatBytes(progress.received)} / {formatBytes(progress.total)}
                </span>
              </div>
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-100">
                <div
                  className={`h-full transition-all ${
                    progress.status === 'error'
                      ? 'bg-rose-600'
                      : progress.status === 'completed'
                        ? 'bg-emerald-600'
                        : 'bg-blue-600'
                  }`}
                  style={{
                    width:
                      progress.total > 0
                        ? `${Math.min(100, Math.round((progress.received / progress.total) * 100))}%`
                        : '100%'
                  }}
                />
              </div>
            </div>
          )}

          {viewMode === 'history' ? (
            <div className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
              <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
                <h2 className="text-base font-bold text-slate-900">Your Download History</h2>
                <button
                  onClick={() => setViewMode('browser')}
                  className="text-xs font-semibold text-blue-700 hover:underline"
                >
                  Back to Files
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 uppercase text-slate-500">
                    <tr>
                      <th className="px-4 py-3">File</th>
                      <th className="px-4 py-3">Virtual Path</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3">Transferred</th>
                      <th className="px-4 py-3">Requested (MYT)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {history.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                          No download activity recorded yet.
                        </td>
                      </tr>
                    ) : (
                      history.map((h) => (
                        <tr key={h.id}>
                          <td className="px-4 py-2.5 font-medium text-slate-900">{h.fileName}</td>
                          <td className="px-4 py-2.5 font-mono text-slate-500">
                            {h.virtualFilePath}
                          </td>
                          <td className="px-4 py-2.5 capitalize font-medium">{h.status}</td>
                          <td className="px-4 py-2.5 text-slate-600">
                            {formatBytes(h.bytesTransferred)}
                          </td>
                          <td className="px-4 py-2.5 text-slate-500">
                            {formatMalaysiaTime(h.requestedAt)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <>
              <form onSubmit={handleSearch} className="flex gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search authorized files by name..."
                    className="w-full rounded-lg border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm"
                  />
                </div>
                <button
                  type="submit"
                  className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800"
                >
                  Search
                </button>
                {searchResults && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchResults(null);
                      setSearchQuery('');
                    }}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-700"
                  >
                    Clear
                  </button>
                )}
              </form>

              {!searchResults && browseData && (
                <nav className="flex flex-wrap items-center gap-1 text-sm text-slate-600">
                  {browseData.breadcrumbs.map((b, idx) => (
                    <span key={b.path || 'root'} className="flex items-center gap-1">
                      {idx > 0 && <ChevronRight className="h-4 w-4 text-slate-400" />}
                      <button
                        onClick={() => openFolder(browseData.mountId, b.path)}
                        className="font-medium text-blue-700 hover:underline"
                      >
                        {b.label}
                      </button>
                    </span>
                  ))}
                </nav>
              )}

              <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
                      <tr>
                        <th className="px-4 py-3">
                          <button onClick={() => toggleSort('name')} className="hover:text-slate-900">
                            Name {sortBy === 'name' ? (sortDir === 'asc' ? '↑' : '↓') : ''}
                          </button>
                        </th>
                        <th className="px-4 py-3">Type</th>
                        <th className="px-4 py-3">
                          <button onClick={() => toggleSort('size')} className="hover:text-slate-900">
                            Size {sortBy === 'size' ? (sortDir === 'asc' ? '↑' : '↓') : ''}
                          </button>
                        </th>
                        <th className="px-4 py-3">
                          <button
                            onClick={() => toggleSort('modifiedAt')}
                            className="hover:text-slate-900"
                          >
                            Modified (MYT){' '}
                            {sortBy === 'modifiedAt' ? (sortDir === 'asc' ? '↑' : '↓') : ''}
                          </button>
                        </th>
                        <th className="px-4 py-3 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {!searchResults &&
                        browseData?.folders.map((folder) => (
                          <tr key={folder.virtualPath} className="hover:bg-slate-50">
                            <td className="px-4 py-2.5">
                              <button
                                onClick={() => openFolder(browseData.mountId, folder.virtualPath)}
                                className="flex items-center gap-2 font-medium text-blue-700 hover:underline"
                              >
                                <Folder className="h-4 w-4 text-blue-600" />
                                {folder.name}
                              </button>
                            </td>
                            <td className="px-4 py-2.5 text-xs text-slate-500">Folder</td>
                            <td className="px-4 py-2.5 text-xs text-slate-400">—</td>
                            <td className="px-4 py-2.5 text-xs text-slate-400">—</td>
                            <td className="px-4 py-2.5 text-right text-xs text-slate-400">Open</td>
                          </tr>
                        ))}

                      {(searchResults ? searchResults.items : browseData?.files ?? []).map((file) => (
                        <tr key={`${file.mountId}:${file.virtualPath}`} className="hover:bg-slate-50">
                          <td className="px-4 py-2.5">
                            <div className="flex items-center gap-2 font-medium text-slate-900">
                              <FileText className="h-4 w-4 text-slate-400" />
                              <span>{file.name}</span>
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-xs text-slate-600">
                            {file.fileType}
                            {file.extension ? ` (.${file.extension})` : ''}
                          </td>
                          <td className="px-4 py-2.5 text-xs text-slate-600">
                            {formatBytes(file.size)}
                          </td>
                          <td className="px-4 py-2.5 text-xs text-slate-500">
                            {formatMalaysiaTime(file.modifiedAt)}
                          </td>
                          <td className="px-4 py-2.5 text-right space-x-1.5">
                            <button
                              onClick={() => void inspectFile(file)}
                              className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-1 text-xs text-slate-700 hover:bg-slate-50"
                            >
                              <Info className="h-3.5 w-3.5" /> Details
                            </button>
                            {file.isReadyForDownload ? (
                              <button
                                onClick={() => void startDownload(file)}
                                className="inline-flex items-center gap-1 rounded bg-blue-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-blue-800"
                              >
                                <Download className="h-3.5 w-3.5" /> Download
                              </button>
                            ) : (
                              <span className="inline-block rounded bg-amber-50 px-2 py-1 text-xs text-amber-700">
                                Preparing...
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}

                      {!searchResults &&
                        browseData &&
                        browseData.folders.length === 0 &&
                        browseData.files.length === 0 && (
                          <tr>
                            <td colSpan={5} className="px-4 py-10 text-center text-slate-400">
                              This folder has no available files.
                            </td>
                          </tr>
                        )}

                      {searchResults && searchResults.items.length === 0 && (
                        <tr>
                          <td colSpan={5} className="px-4 py-10 text-center text-slate-400">
                            No authorized files match "{searchResults.query}".
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                {!searchResults && browseData && browseData.pagination.totalPages > 1 && (
                  <div className="flex items-center justify-between border-t border-slate-200 px-4 py-2.5 text-xs text-slate-600">
                    <span>
                      Page {browseData.pagination.page} of {browseData.pagination.totalPages} (
                      {browseData.pagination.totalItems} files)
                    </span>
                    <div className="space-x-2">
                      <button
                        disabled={page <= 1}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                        className="rounded border border-slate-300 px-2.5 py-1 disabled:opacity-40"
                      >
                        Previous
                      </button>
                      <button
                        disabled={page >= browseData.pagination.totalPages}
                        onClick={() => setPage((p) => p + 1)}
                        className="rounded border border-slate-300 px-2.5 py-1 disabled:opacity-40"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </main>
      </div>

      {selectedFile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 px-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">File Details</h3>
              <button onClick={() => setSelectedFile(null)} className="text-slate-400">
                <X className="h-4 w-4" />
              </button>
            </div>
            <dl className="space-y-2 text-xs">
              <div className="flex justify-between">
                <dt className="text-slate-500">File Name</dt>
                <dd className="font-semibold text-slate-900">{selectedFile.name}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500">Virtual Path</dt>
                <dd className="font-mono text-slate-700">/{selectedFile.virtualPath}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500">Type</dt>
                <dd className="text-slate-700">{selectedFile.fileType}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500">Size</dt>
                <dd className="text-slate-700">{formatBytes(selectedFile.size)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500">Modified (MYT)</dt>
                <dd className="text-slate-700">{formatMalaysiaTime(selectedFile.modifiedAt)}</dd>
              </div>
            </dl>
            {selectedFile.isReadyForDownload && (
              <button
                onClick={() => {
                  const target = selectedFile;
                  setSelectedFile(null);
                  void startDownload(target);
                }}
                className="w-full rounded-lg bg-blue-700 py-2 text-xs font-semibold text-white hover:bg-blue-800"
              >
                Download File
              </button>
            )}
          </div>
        </div>
      )}

      {showPwModal && <ChangePasswordModal onClose={() => setShowPwModal(false)} />}
    </div>
  );
}

function SidebarTreeBranch({
  node,
  selectedMountId,
  currentPath,
  onSelect,
  depth = 0
}: {
  node: PortalTreeNode;
  selectedMountId: string;
  currentPath: string;
  onSelect: (mountId: string, virtualPath: string) => void;
  depth?: number;
}) {
  const isActive = selectedMountId === node.mountId && currentPath === node.virtualPath;
  return (
    <div>
      <button
        onClick={() => onSelect(node.mountId, node.virtualPath)}
        style={{ paddingLeft: `${depth * 14 + 8}px` }}
        className={`flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs transition ${
          isActive ? 'bg-blue-50 font-semibold text-blue-700' : 'text-slate-700 hover:bg-slate-100'
        }`}
      >
        <Folder className="h-3.5 w-3.5 shrink-0 text-blue-600" />
        <span className="truncate">{node.name}</span>
      </button>
      {node.children.map((child) => (
        <SidebarTreeBranch
          key={`${child.mountId}:${child.virtualPath}`}
          node={child}
          selectedMountId={selectedMountId}
          currentPath={currentPath}
          onSelect={onSelect}
          depth={depth + 1}
        />
      ))}
    </div>
  );
}

function ChangePasswordModal({ onClose }: { onClose: () => void }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiRequest<{ ok: boolean; csrfToken: string }>(
        '/api/v1/auth/change-password',
        {
          method: 'POST',
          body: JSON.stringify({ currentPassword, newPassword })
        }
      );
      setCsrfToken(res.csrfToken);
      setSuccess(true);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to change password.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 px-4">
      <div className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl">
        <h2 className="text-base font-bold text-slate-900">Change Password</h2>
        {error && (
          <div className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{error}</div>
        )}
        {success ? (
          <div className="mt-4 space-y-3">
            <p className="text-sm text-emerald-700">Password updated successfully.</p>
            <button
              onClick={onClose}
              className="w-full rounded-lg bg-blue-700 py-2 text-xs font-semibold text-white"
            >
              Close
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-4 space-y-3 text-sm">
            <input
              type="password"
              required
              placeholder="Current password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2"
            />
            <input
              type="password"
              required
              minLength={12}
              placeholder="New password (min 12 chars)"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-lg bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white"
              >
                Update
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
