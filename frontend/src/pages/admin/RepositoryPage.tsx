import { useCallback, useEffect, useState } from 'react';
import { Folder, FolderOpen, FileText, RefreshCw, EyeOff, Ban, CheckCircle } from 'lucide-react';
import type { AdminBrowseResult, GlobalFolderStatus } from '@bursabrowser/shared';
import { apiRequest, ApiClientError, formatMalaysiaTime } from '../../api/client';
import { RootFolderPickerModal } from '../../components/RootFolderPickerModal';

export function RepositoryPage({ isSuperAdmin = false }: { isSuperAdmin?: boolean }) {
  const [currentPath, setCurrentPath] = useState('');
  const [listing, setListing] = useState<AdminBrowseResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [savingRoot, setSavingRoot] = useState(false);

  const browse = useCallback(async (targetPath: string) => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (targetPath) qs.set('path', targetPath);
      const res = await apiRequest<AdminBrowseResult>(
        `/api/v1/admin/repository/browse?${qs.toString()}`
      );
      setListing(res);
      setCurrentPath(res.currentPath);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to browse repository.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void browse('');
  }, [browse]);

  const setGlobalStatus = async (folderId: string, globalStatus: GlobalFolderStatus) => {
    try {
      await apiRequest(`/api/v1/admin/folders/${folderId}/global-status`, {
        method: 'PATCH',
        body: JSON.stringify({ globalStatus })
      });
      await browse(currentPath);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to update folder status.');
    }
  };

  const handleChangeRootFolder = async (selectedPath: string) => {
    setSavingRoot(true);
    setError(null);
    setNotice(null);
    try {
      await apiRequest('/api/v1/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings: { repo_root: selectedPath } })
      });
      setPickerOpen(false);
      setNotice(`Repository root folder updated to ${selectedPath}`);
      await browse('');
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to update root folder.');
      setPickerOpen(false);
    } finally {
      setSavingRoot(false);
    }
  };

  const parts = currentPath ? currentPath.split('/') : [];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">File Repository (Read-Only View)</h1>
          <p className="text-sm text-slate-500">
            Live read-only view of discovered folders and files with global visibility controls
          </p>
          {listing?.rootPath && (
            <div className="mt-1 text-xs text-slate-500">
              Root Folder:{' '}
              <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700">
                {listing.rootPath}
              </code>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          {isSuperAdmin && (
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm font-medium text-blue-700 hover:bg-blue-100"
            >
              <FolderOpen className="h-4 w-4" /> Set Root Folder
            </button>
          )}
          <button
            onClick={() => void browse(currentPath)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="h-4 w-4" /> Rescan
          </button>
        </div>
      </div>

      <nav className="flex items-center gap-1.5 text-sm text-slate-600">
        <button onClick={() => void browse('')} className="font-semibold text-blue-700 hover:underline">
          Repository Root
        </button>
        {parts.map((part, idx) => {
          const target = parts.slice(0, idx + 1).join('/');
          return (
            <span key={target} className="flex items-center gap-1.5">
              <span>/</span>
              <button onClick={() => void browse(target)} className="hover:underline">
                {part}
              </button>
            </span>
          );
        })}
      </nav>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-700">
          {notice}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        {loading || !listing ? (
          <div className="p-8 text-center text-sm text-slate-400">Loading directory...</div>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-4 py-3">Name</th>
                <th className="px-4 py-3">Status / Readiness</th>
                <th className="px-4 py-3">Size</th>
                <th className="px-4 py-3">Modified (MYT)</th>
                <th className="px-4 py-3 text-right">Global Controls</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {listing.folders.map((folder) => (
                <tr key={folder.id} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5">
                    <button
                      onClick={() => void browse(folder.repoRelPath)}
                      className="flex items-center gap-2 font-medium text-blue-700 hover:underline"
                    >
                      <Folder className="h-4 w-4 text-blue-600" />
                      {folder.name}
                    </button>
                  </td>
                  <td className="px-4 py-2.5 text-xs capitalize">{folder.globalStatus}</td>
                  <td className="px-4 py-2.5 text-xs text-slate-400">Folder</td>
                  <td className="px-4 py-2.5 text-xs text-slate-400">—</td>
                  <td className="px-4 py-2.5 text-right space-x-1.5">
                    {folder.globalStatus !== 'active' && (
                      <button
                        onClick={() => void setGlobalStatus(folder.id, 'active')}
                        className="inline-flex items-center gap-1 rounded border border-emerald-200 px-2 py-1 text-xs text-emerald-700"
                      >
                        <CheckCircle className="h-3 w-3" /> Restore
                      </button>
                    )}
                    {folder.globalStatus !== 'hidden' && (
                      <button
                        onClick={() => void setGlobalStatus(folder.id, 'hidden')}
                        className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-1 text-xs text-slate-700"
                      >
                        <EyeOff className="h-3 w-3" /> Hide Globally
                      </button>
                    )}
                    {folder.globalStatus !== 'disabled' && (
                      <button
                        onClick={() => void setGlobalStatus(folder.id, 'disabled')}
                        className="inline-flex items-center gap-1 rounded border border-amber-200 px-2 py-1 text-xs text-amber-700"
                      >
                        <Ban className="h-3 w-3" /> Disable Globally
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {listing.files.map((file) => (
                <tr key={file.repoRelPath}>
                  <td className="px-4 py-2.5 flex items-center gap-2 text-slate-800">
                    <FileText className="h-4 w-4 text-slate-400" />
                    {file.name}
                  </td>
                  <td className="px-4 py-2.5 text-xs">
                    {file.isReadyForDownload ? (
                      <span className="text-emerald-700 font-medium">Ready</span>
                    ) : (
                      <span className="text-amber-700 font-medium">
                        In Progress ({file.inProgressReason})
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-slate-600">
                    {file.size.toLocaleString()} B
                  </td>
                  <td className="px-4 py-2.5 text-xs text-slate-500">
                    {formatMalaysiaTime(file.modifiedAt)}
                  </td>
                  <td className="px-4 py-2.5 text-right text-xs text-slate-400">Read-Only</td>
                </tr>
              ))}
              {listing.folders.length === 0 && listing.files.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                    Empty directory.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      {isSuperAdmin && (
        <RootFolderPickerModal
          isOpen={pickerOpen}
          initialPath={listing?.rootPath ?? ''}
          confirmLabel="Set Root Folder"
          saving={savingRoot}
          onClose={() => setPickerOpen(false)}
          onConfirm={handleChangeRootFolder}
        />
      )}
    </div>
  );
}
