import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ArrowUp, Check, Folder, HardDrive, Loader2, X } from 'lucide-react';
import type { ServerDirectoryBrowseResponse } from '@bursabrowser/shared';
import { apiRequest, ApiClientError } from '../api/client';

export interface RootFolderPickerModalProps {
  isOpen: boolean;
  initialPath?: string | null;
  title?: string;
  confirmLabel?: string;
  saving?: boolean;
  onClose: () => void;
  onConfirm: (selectedPath: string) => void | Promise<void>;
}

export function RootFolderPickerModal({
  isOpen,
  initialPath,
  title = 'Select Repository Root Folder',
  confirmLabel = 'Select This Folder',
  saving = false,
  onClose,
  onConfirm
}: RootFolderPickerModalProps) {
  const [data, setData] = useState<ServerDirectoryBrowseResponse | null>(null);
  const [pathInput, setPathInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDirectory = useCallback(async (targetPath?: string | null) => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (targetPath && targetPath.trim()) {
        qs.set('path', targetPath.trim());
      }
      const query = qs.toString();
      const res = await apiRequest<ServerDirectoryBrowseResponse>(
        `/api/v1/admin/settings/directories${query ? `?${query}` : ''}`
      );
      setData(res);
      setPathInput(res.currentPath ?? '');
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to browse server directories.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    void loadDirectory(initialPath ?? '');
  }, [isOpen, initialPath, loadDirectory]);

  if (!isOpen) return null;

  const handleGoToPath = (e: FormEvent) => {
    e.preventDefault();
    void loadDirectory(pathInput.trim());
  };

  const canGoUp =
    data !== null &&
    (data.parentPath !== null || (data.platform === 'win32' && data.currentPath !== null));

  const handleGoUp = () => {
    if (!data) return;
    if (data.parentPath) {
      void loadDirectory(data.parentPath);
    } else if (data.platform === 'win32' && data.currentPath !== null) {
      void loadDirectory('');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div>
            <h2 className="text-base font-bold text-slate-900">{title}</h2>
            <p className="text-xs text-slate-500">
              Browse readable folders on the server host or jump to an absolute path
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 disabled:opacity-50"
            aria-label="Close folder picker"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form
          onSubmit={handleGoToPath}
          className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-5 py-3"
        >
          <button
            type="button"
            onClick={handleGoUp}
            disabled={loading || saving || !canGoUp}
            title="Parent directory"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            <ArrowUp className="h-3.5 w-3.5" /> Up
          </button>
          <input
            type="text"
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder={
              data?.platform === 'win32'
                ? 'Enter path (e.g. C:\\Ftp Services) or pick a drive below'
                : 'Enter path (e.g. /srv/ftp)'
            }
            className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs text-slate-800 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
          />
          <button
            type="submit"
            disabled={loading || saving}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            Open
          </button>
        </form>

        {error && (
          <div className="mx-5 mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {error}
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-5 py-3">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading directories...
            </div>
          ) : !data || data.directories.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">
              {data?.currentPath
                ? 'No subdirectories found in this folder.'
                : 'No accessible drives or directories found.'}
            </div>
          ) : (
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
              {data.directories.map((dir) => (
                <li key={dir.path}>
                  <button
                    type="button"
                    onClick={() => void loadDirectory(dir.path)}
                    disabled={saving}
                    className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-sm hover:bg-blue-50/60"
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      {data.currentPath === null ? (
                        <HardDrive className="h-4 w-4 shrink-0 text-slate-500" />
                      ) : (
                        <Folder className="h-4 w-4 shrink-0 text-blue-600" />
                      )}
                      <span className="truncate font-medium text-slate-800">{dir.name}</span>
                    </span>
                    <span className="ml-3 shrink-0 text-[11px] text-slate-400">Open</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-5 py-3.5">
          <div className="min-w-0 flex-1 text-xs text-slate-600">
            <span className="font-semibold text-slate-700">Selected: </span>
            <span className="font-mono break-all">
              {data?.currentPath ?? 'Choose a drive or enter a path'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!data?.currentPath || loading || saving}
              onClick={() => {
                if (data?.currentPath) {
                  void onConfirm(data.currentPath);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
            >
              <Check className="h-3.5 w-3.5" />
              {saving ? 'Applying...' : confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
