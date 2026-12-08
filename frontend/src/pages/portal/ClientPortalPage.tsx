import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Archive,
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
  X
} from 'lucide-react';
import type {
  AuthenticatedUser,
  BatchDownloadInitiateResponse,
  BatchDownloadSelectionItem,
  PortalBrowseResponse,
  PortalDashboardResponse,
  PortalDownloadHistoryItem,
  PortalFileEntry,
  PortalFolderEntry,
  PortalSearchResponse,
  PortalTreeNode
} from '@bursabrowser/shared';
import {
  apiRequest,
  ApiClientError,
  formatMalaysiaTime,
  setCsrfToken
} from '../../api/client';
import { useBranding } from '../../branding/BrandingContext';
import { SystemBrandMark } from '../../components/SystemBrandMark';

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
  isArchive?: boolean;
  status: 'downloading' | 'completed' | 'error';
  message?: string;
}

interface SelectedPortalItem {
  key: string;
  mountId: string;
  path: string;
  kind: 'file' | 'folder';
  name: string;
  fileCount: number;
  size: number;
}

function makeSelectionKey(mountId: string, kind: 'file' | 'folder', path: string): string {
  return `${mountId}:${kind}:${path}`;
}

export function ClientPortalPage({
  user,
  onLogout
}: {
  user: AuthenticatedUser;
  onLogout: () => void;
}) {
  const { branding } = useBranding();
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
  const [selectedItems, setSelectedItems] = useState<Map<string, SelectedPortalItem>>(new Map());
  const [batchBusy, setBatchBusy] = useState(false);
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
      setSelectedItems(new Map());
      return;
    }
    setError(null);
    try {
      const qs = new URLSearchParams({ q: searchQuery.trim(), page: '1', pageSize: '50' });
      const res = await apiRequest<PortalSearchResponse>(
        `/api/v1/portal/search?${qs.toString()}`
      );
      setSearchResults(res);
      setSelectedItems(new Map());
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

  const streamUrlToDownload = async (
    downloadUrl: string,
    fileName: string,
    expectedTotal: number,
    isArchive = false,
    displayLabel?: string
  ) => {
    const label = displayLabel ?? fileName;
    if (expectedTotal > 250 * 1024 * 1024) {
      window.location.assign(downloadUrl);
      return;
    }

    setProgress({
      fileName: label,
      received: 0,
      total: expectedTotal,
      isArchive,
      status: 'downloading'
    });

    const response = await fetch(downloadUrl, { credentials: 'include' });
    if (!response.ok || !response.body) {
      let msg = `Download failed (${response.status})`;
      try {
        const parsed = (await response.json()) as { error?: { message?: string } };
        if (parsed?.error?.message) msg = parsed.error.message;
      } catch {
        // Ignore non-JSON response
      }
      throw new Error(msg);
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
          fileName: label,
          received,
          total: expectedTotal,
          isArchive,
          status: 'downloading'
        });
      }
    }

    const blob = new Blob(chunks, isArchive ? { type: 'application/zip' } : undefined);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);

    setProgress({
      fileName: label,
      received,
      total: isArchive ? received : expectedTotal,
      isArchive,
      status: 'completed'
    });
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

      await streamUrlToDownload(init.downloadUrl, init.fileName, init.fileSize, false);
    } catch (err) {
      const message =
        err instanceof ApiClientError || err instanceof Error
          ? err.message
          : 'Download failed.';
      setError(message);
      setProgress((prev) => (prev ? { ...prev, status: 'error', message } : null));
    }
  };

  const startBatchDownload = async (
    items: BatchDownloadSelectionItem[],
    format: 'zip' | 'individual',
    archiveName?: string
  ) => {
    if (items.length === 0 || batchBusy) return;
    setError(null);
    setBatchBusy(true);
    try {
      const res = await apiRequest<BatchDownloadInitiateResponse>(
        '/api/v1/portal/downloads/batch',
        {
          method: 'POST',
          body: JSON.stringify({ items, format, archiveName })
        }
      );

      if (res.mode === 'zip' && res.downloadUrl && res.archiveName) {
        await streamUrlToDownload(
          res.downloadUrl,
          res.archiveName,
          res.totalSize,
          true,
          `${res.archiveName} (${res.totalFiles} files)`
        );
      } else {
        for (let i = 0; i < res.files.length; i++) {
          const f = res.files[i]!;
          if (!f.downloadUrl) continue;
          const label =
            res.files.length > 1
              ? `(${i + 1}/${res.files.length}) ${f.fileName}`
              : f.fileName;
          await streamUrlToDownload(f.downloadUrl, f.fileName, f.fileSize, false, label);
        }
      }
      setSelectedItems(new Map());
    } catch (err) {
      const message =
        err instanceof ApiClientError || err instanceof Error
          ? err.message
          : 'Batch download failed.';
      setError(message);
      setProgress((prev) => (prev ? { ...prev, status: 'error', message } : null));
    } finally {
      setBatchBusy(false);
    }
  };

  const openFolder = (mountId: string, subPath: string) => {
    setSearchResults(null);
    setSelectedItems(new Map());
    setViewMode('browser');
    setSelectedMountId(mountId);
    setCurrentPath(subPath);
    setPage(1);
  };

  const visibleFiles = searchResults ? searchResults.items : (browseData?.files ?? []);
  const visibleFolders: PortalFolderEntry[] = !searchResults ? (browseData?.folders ?? []) : [];

  const selectableOnPage = useMemo(() => {
    const out: SelectedPortalItem[] = [];
    if (!searchResults && browseData) {
      for (const folder of browseData.folders) {
        if (folder.readyFileCount > 0) {
          out.push({
            key: makeSelectionKey(browseData.mountId, 'folder', folder.virtualPath),
            mountId: browseData.mountId,
            path: folder.virtualPath,
            kind: 'folder',
            name: folder.name,
            fileCount: folder.readyFileCount,
            size: 0
          });
        }
      }
    }
    for (const file of visibleFiles) {
      if (file.isReadyForDownload) {
        out.push({
          key: makeSelectionKey(file.mountId, 'file', file.virtualPath),
          mountId: file.mountId,
          path: file.virtualPath,
          kind: 'file',
          name: file.name,
          fileCount: 1,
          size: file.size
        });
      }
    }
    return out;
  }, [searchResults, browseData, visibleFiles]);

  const showSelectionColumn = useMemo(() => {
    if (searchResults) {
      return visibleFiles.filter((f) => f.isReadyForDownload).length > 1;
    }
    if (!browseData) return false;
    return (
      browseData.folderStats.readyFileCount > 1 ||
      selectableOnPage.length > 1 ||
      browseData.folders.some((f) => f.readyFileCount > 1)
    );
  }, [searchResults, browseData, visibleFiles, selectableOnPage]);

  const allOnPageSelected =
    selectableOnPage.length > 0 && selectableOnPage.every((item) => selectedItems.has(item.key));

  const toggleSelectAllOnPage = () => {
    setSelectedItems((prev) => {
      const next = new Map(prev);
      if (allOnPageSelected) {
        for (const item of selectableOnPage) next.delete(item.key);
      } else {
        for (const item of selectableOnPage) next.set(item.key, item);
      }
      return next;
    });
  };

  const toggleItemSelection = (item: SelectedPortalItem) => {
    setSelectedItems((prev) => {
      const next = new Map(prev);
      if (next.has(item.key)) {
        next.delete(item.key);
      } else {
        next.set(item.key, item);
      }
      return next;
    });
  };

  const selectionSummary = useMemo(() => {
    let fileCount = 0;
    let totalSize = 0;
    let hasFolder = false;
    const payload: BatchDownloadSelectionItem[] = [];
    for (const item of selectedItems.values()) {
      fileCount += item.fileCount;
      totalSize += item.size;
      if (item.kind === 'folder') hasFolder = true;
      payload.push({ mountId: item.mountId, path: item.path, kind: item.kind });
    }
    return { itemCount: selectedItems.size, fileCount, totalSize, hasFolder, payload };
  }, [selectedItems]);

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
            <SystemBrandMark
              systemName={branding.systemName}
              imageUrl={branding.systemImageUrl}
            />
            <div>
              <div className="text-base font-bold text-slate-900">{branding.systemName}</div>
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
                  {progress.isArchive && progress.status === 'downloading'
                    ? `${formatBytes(progress.received)} downloaded (uncompressed ~${formatBytes(progress.total)})`
                    : `${formatBytes(progress.received)} / ${formatBytes(progress.total)}`}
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
                <div className="flex flex-wrap items-center justify-between gap-2">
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

                  {browseData.folderStats.readyFileCount > 1 && (
                    <button
                      type="button"
                      disabled={batchBusy}
                      onClick={() =>
                        void startBatchDownload(
                          [
                            {
                              mountId: browseData.mountId,
                              path: browseData.currentPath,
                              kind: 'folder'
                            }
                          ],
                          'zip'
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-800 hover:bg-blue-100 disabled:opacity-50"
                    >
                      <Archive className="h-3.5 w-3.5" />
                      Download Folder as ZIP ({browseData.folderStats.readyFileCount} files)
                    </button>
                  )}
                </div>
              )}

              {selectionSummary.itemCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50/80 px-4 py-2.5">
                  <div className="text-xs font-medium text-blue-950">
                    <span className="font-bold">{selectionSummary.itemCount}</span>{' '}
                    {selectionSummary.itemCount === 1 ? 'item' : 'items'} selected
                    {(selectionSummary.hasFolder ||
                      selectionSummary.fileCount !== selectionSummary.itemCount) && (
                      <span className="text-blue-700">
                        {' '}
                        ({selectionSummary.fileCount} ready{' '}
                        {selectionSummary.fileCount === 1 ? 'file' : 'files'})
                      </span>
                    )}
                    {!selectionSummary.hasFolder && selectionSummary.totalSize > 0 && (
                      <span className="text-blue-700">
                        {' '}
                        · {formatBytes(selectionSummary.totalSize)}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {selectionSummary.fileCount > 1 ? (
                      <>
                        <button
                          type="button"
                          disabled={batchBusy}
                          onClick={() => void startBatchDownload(selectionSummary.payload, 'zip')}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
                        >
                          <Archive className="h-3.5 w-3.5" /> Download as ZIP
                        </button>
                        {selectionSummary.fileCount <= 50 && (
                          <button
                            type="button"
                            disabled={batchBusy}
                            onClick={() =>
                              void startBatchDownload(selectionSummary.payload, 'individual')
                            }
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                          >
                            <Download className="h-3.5 w-3.5" /> Download Individually
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={batchBusy}
                        onClick={() =>
                          void startBatchDownload(selectionSummary.payload, 'individual')
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
                      >
                        <Download className="h-3.5 w-3.5" /> Download Selected
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={batchBusy}
                      onClick={() => setSelectedItems(new Map())}
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      Clear
                    </button>
                  </div>
                </div>
              )}

              <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
                      <tr>
                        {showSelectionColumn && (
                          <th className="w-10 px-4 py-3">
                            <input
                              type="checkbox"
                              aria-label="Select all available items"
                              checked={allOnPageSelected}
                              onChange={toggleSelectAllOnPage}
                              className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                            />
                          </th>
                        )}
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
                        browseData &&
                        visibleFolders.map((folder) => {
                          const fKey = makeSelectionKey(
                            browseData.mountId,
                            'folder',
                            folder.virtualPath
                          );
                          const isChecked = selectedItems.has(fKey);
                          const canSelectFolder = folder.readyFileCount > 0;
                          return (
                            <tr key={folder.virtualPath} className="hover:bg-slate-50">
                              {showSelectionColumn && (
                                <td className="px-4 py-2.5">
                                  <input
                                    type="checkbox"
                                    aria-label={`Select folder ${folder.name}`}
                                    disabled={!canSelectFolder}
                                    checked={isChecked}
                                    onChange={() =>
                                      toggleItemSelection({
                                        key: fKey,
                                        mountId: browseData.mountId,
                                        path: folder.virtualPath,
                                        kind: 'folder',
                                        name: folder.name,
                                        fileCount: folder.readyFileCount,
                                        size: 0
                                      })
                                    }
                                    className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 disabled:opacity-40"
                                  />
                                </td>
                              )}
                              <td className="px-4 py-2.5">
                                <button
                                  onClick={() => openFolder(browseData.mountId, folder.virtualPath)}
                                  className="flex items-center gap-2 font-medium text-blue-700 hover:underline"
                                >
                                  <Folder className="h-4 w-4 text-blue-600" />
                                  {folder.name}
                                </button>
                              </td>
                              <td className="px-4 py-2.5 text-xs text-slate-500">
                                Folder (
                                {folder.readyFileCount === 0
                                  ? '0 ready files'
                                  : `${folder.readyFileCount} ${folder.readyFileCount === 1 ? 'file' : 'files'}`}
                                )
                              </td>
                              <td className="px-4 py-2.5 text-xs text-slate-400">—</td>
                              <td className="px-4 py-2.5 text-xs text-slate-400">—</td>
                              <td className="px-4 py-2.5 text-right space-x-1.5">
                                {folder.readyFileCount > 1 && (
                                  <button
                                    type="button"
                                    disabled={batchBusy}
                                    onClick={() =>
                                      void startBatchDownload(
                                        [
                                          {
                                            mountId: browseData.mountId,
                                            path: folder.virtualPath,
                                            kind: 'folder'
                                          }
                                        ],
                                        'zip'
                                      )
                                    }
                                    className="inline-flex items-center gap-1 rounded bg-blue-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
                                  >
                                    <Archive className="h-3.5 w-3.5" /> ZIP
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openFolder(browseData.mountId, folder.virtualPath)}
                                  className="inline-flex items-center rounded border border-slate-300 px-2 py-1 text-xs text-slate-700 hover:bg-slate-50"
                                >
                                  Open
                                </button>
                              </td>
                            </tr>
                          );
                        })}

                      {visibleFiles.map((file) => {
                        const fKey = makeSelectionKey(file.mountId, 'file', file.virtualPath);
                        const isChecked = selectedItems.has(fKey);
                        return (
                          <tr key={`${file.mountId}:${file.virtualPath}`} className="hover:bg-slate-50">
                            {showSelectionColumn && (
                              <td className="px-4 py-2.5">
                                <input
                                  type="checkbox"
                                  aria-label={`Select file ${file.name}`}
                                  disabled={!file.isReadyForDownload}
                                  checked={isChecked}
                                  onChange={() =>
                                    toggleItemSelection({
                                      key: fKey,
                                      mountId: file.mountId,
                                      path: file.virtualPath,
                                      kind: 'file',
                                      name: file.name,
                                      fileCount: 1,
                                      size: file.size
                                    })
                                  }
                                  className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 disabled:opacity-40"
                                />
                              </td>
                            )}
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
                        );
                      })}

                      {!searchResults &&
                        browseData &&
                        browseData.folders.length === 0 &&
                        browseData.files.length === 0 && (
                          <tr>
                            <td
                              colSpan={showSelectionColumn ? 6 : 5}
                              className="px-4 py-10 text-center text-slate-400"
                            >
                              This folder has no available files.
                            </td>
                          </tr>
                        )}

                      {searchResults && searchResults.items.length === 0 && (
                        <tr>
                          <td
                            colSpan={showSelectionColumn ? 6 : 5}
                            className="px-4 py-10 text-center text-slate-400"
                          >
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
        className={`flex w-full items-center justify-between gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs transition ${
          isActive ? 'bg-blue-50 font-semibold text-blue-700' : 'text-slate-700 hover:bg-slate-100'
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Folder className="h-3.5 w-3.5 shrink-0 text-blue-600" />
          <span className="truncate">{node.name}</span>
        </span>
        {node.readyFileCount > 0 && (
          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
            {node.readyFileCount}
          </span>
        )}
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
