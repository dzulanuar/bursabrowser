import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  Copy,
  Check,
  FolderOpen,
  Image as ImageIcon,
  Network,
  RotateCcw,
  Save,
  Shield,
  Upload
} from 'lucide-react';
import type { AdminSettingsResponse, SystemSettingRow } from '@bursabrowser/shared';
import { apiRequest, ApiClientError, formatMalaysiaTime } from '../../api/client';
import { useBranding } from '../../branding/BrandingContext';
import { RootFolderPickerModal } from '../../components/RootFolderPickerModal';
import { SystemBrandMark } from '../../components/SystemBrandMark';

const BRANDING_KEYS = new Set(['system_name', 'system_image']);
const DEPLOY_PORT_KEYS = new Set(['deploy_app_port', 'deploy_https_port', 'deploy_http_port']);
const REPO_ROOT_KEY = 'repo_root';
const MAX_IMAGE_BYTES = 512 * 1024;

export function SystemSettingsPage() {
  const { branding, refreshBranding } = useBranding();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [settings, setSettings] = useState<SystemSettingRow[]>([]);
  const [runtime, setRuntime] = useState<AdminSettingsResponse['runtime'] | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [systemName, setSystemName] = useState('BursaBrowser');
  const [imageModified, setImageModified] = useState(false);
  const [draftSystemImage, setDraftSystemImage] = useState<string | null>(null);
  const [selectedFileName, setSelectedFileName] = useState<string | null>(null);
  const [deployPorts, setDeployPorts] = useState({
    deploy_app_port: '3000',
    deploy_https_port: '443',
    deploy_http_port: '80'
  });
  const [draftRepoRoot, setDraftRepoRoot] = useState('');
  const [repoRootModified, setRepoRootModified] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const [copiedSnippet, setCopiedSnippet] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const applySettingsResponse = (res: AdminSettingsResponse) => {
    setSettings(res.settings);
    setRuntime(res.runtime);

    const byKey = new Map(res.settings.map((s) => [s.key, s]));
    const nameRow = byKey.get('system_name');
    setSystemName(
      typeof nameRow?.value === 'string' && nameRow.value.trim()
        ? nameRow.value
        : 'BursaBrowser'
    );

    const imgRow = byKey.get('system_image');
    setDraftSystemImage(typeof imgRow?.value === 'string' ? imgRow.value : null);
    setImageModified(false);
    setSelectedFileName(null);

    setDeployPorts({
      deploy_app_port: String(byKey.get('deploy_app_port')?.value ?? res.runtime.configuredPort ?? 3000),
      deploy_https_port: String(byKey.get('deploy_https_port')?.value ?? 443),
      deploy_http_port: String(byKey.get('deploy_http_port')?.value ?? 80)
    });

    const repoRow = byKey.get(REPO_ROOT_KEY);
    setDraftRepoRoot(typeof repoRow?.value === 'string' ? repoRow.value : '');
    setRepoRootModified(false);

    const nextDrafts: Record<string, string> = {};
    for (const s of res.settings) {
      if (BRANDING_KEYS.has(s.key) || DEPLOY_PORT_KEYS.has(s.key) || s.key === REPO_ROOT_KEY) {
        continue;
      }
      nextDrafts[s.key] = typeof s.value === 'string' ? s.value : JSON.stringify(s.value);
    }
    setDrafts(nextDrafts);
  };

  const load = async () => {
    setError(null);
    try {
      const res = await apiRequest<AdminSettingsResponse>('/api/v1/admin/settings');
      applySettingsResponse(res);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to load settings.');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const policySettings = useMemo(
    () =>
      settings.filter(
        (s) =>
          !BRANDING_KEYS.has(s.key) &&
          !DEPLOY_PORT_KEYS.has(s.key) &&
          s.key !== REPO_ROOT_KEY
      ),
    [settings]
  );

  const previewImageUrl = imageModified ? draftSystemImage : branding.systemImageUrl;

  const handleImagePick = (e: ChangeEvent<HTMLInputElement>) => {
    setError(null);
    setSavedMsg(null);
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > MAX_IMAGE_BYTES) {
      setError('System image must be 512 KB or smaller.');
      e.target.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        setError('Unable to read selected image file.');
        return;
      }
      setDraftSystemImage(reader.result);
      setImageModified(true);
      setSelectedFileName(file.name);
    };
    reader.onerror = () => {
      setError('Failed to read selected image file.');
    };
    reader.readAsDataURL(file);
  };

  const handleResetImage = () => {
    setError(null);
    setSavedMsg(null);
    setDraftSystemImage(null);
    setImageModified(true);
    setSelectedFileName(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedSnippet(id);
      setTimeout(() => setCopiedSnippet((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      // Ignore clipboard failures in restricted browser contexts
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSavedMsg(null);

    const trimmedName = systemName.trim();
    if (!trimmedName || trimmedName.length > 80) {
      setError('System name must be between 1 and 80 characters.');
      return;
    }

    const parsedPorts: Record<string, number> = {};
    for (const [key, raw] of Object.entries(deployPorts)) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        setError(`Deploy port "${key}" must be an integer between 1 and 65535.`);
        return;
      }
      parsedPorts[key] = n;
    }

    if (
      new Set([
        parsedPorts.deploy_app_port,
        parsedPorts.deploy_https_port,
        parsedPorts.deploy_http_port
      ]).size !== 3
    ) {
      setError('Deploy ports (App, HTTPS, and HTTP) must all be distinct port numbers.');
      return;
    }

    const payload: Record<string, unknown> = {
      system_name: trimmedName,
      ...parsedPorts
    };

    if (imageModified) {
      payload.system_image = draftSystemImage;
    }

    if (repoRootModified) {
      const trimmedRoot = draftRepoRoot.trim();
      payload.repo_root = trimmedRoot ? trimmedRoot : null;
    }

    for (const row of policySettings) {
      const raw = drafts[row.key] ?? '';
      if (row.key === 'display_timezone') {
        payload[row.key] = raw;
      } else {
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          setError(`Setting "${row.key}" must be a valid number.`);
          return;
        }
        payload[row.key] = num;
      }
    }

    setSaving(true);
    try {
      const res = await apiRequest<AdminSettingsResponse>('/api/v1/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings: payload })
      });
      applySettingsResponse(res);
      await refreshBranding();
      setSavedMsg('System configuration updated and recorded in the audit trail.');
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const appPortNum = Number(deployPorts.deploy_app_port) || 3000;
  const httpsPortNum = Number(deployPorts.deploy_https_port) || 443;
  const httpPortNum = Number(deployPorts.deploy_http_port) || 80;
  const firewallCmd = `.\\deploy\\windows\\03-configure-firewall.ps1 -HttpsPort ${httpsPortNum} -InternalAppPort ${appPortNum}`;
  const caddySnippet = `{\n    http_port ${httpPortNum}\n    https_port ${httpsPortNum}\n}\n\nfiles.example.com:${httpsPortNum} {\n    reverse_proxy 127.0.0.1:${appPortNum} {\n        flush_interval -1\n    }\n}`;
  const iisTarget = `http://127.0.0.1:${appPortNum}/{R:1}`;

  const savedAppPort = settings.find((s) => s.key === 'deploy_app_port')?.value;
  const restartNeeded =
    runtime?.activePort !== null &&
    runtime?.activePort !== undefined &&
    typeof savedAppPort === 'number' &&
    runtime.activePort !== savedAppPort;

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">System &amp; Security Settings</h1>
        <p className="text-sm text-slate-500">
          Super Administrator system branding, deployment ports, security policies, and session thresholds
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
          {error}
        </div>
      )}
      {savedMsg && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-700">
          {savedMsg}
        </div>
      )}

      <form onSubmit={handleSave} className="space-y-6">
        {/* Repository Root Folder */}
        <section className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <FolderOpen className="h-4 w-4 text-blue-700" />
              <div>
                <h2 className="text-sm font-bold text-slate-900">Repository Root Folder</h2>
                <p className="text-xs text-slate-500">
                  Physical read-only directory scanned for client file distribution
                </p>
              </div>
            </div>
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                draftRepoRoot.trim()
                  ? 'bg-blue-100 text-blue-800'
                  : 'bg-slate-200 text-slate-700'
              }`}
            >
              {draftRepoRoot.trim() ? 'Custom UI Override' : 'Default (.env REPO_ROOT)'}
              {repoRootModified ? ' · Unsaved' : ''}
            </span>
          </div>

          <div className="space-y-3 p-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="max-w-lg">
                <label htmlFor="repo-root-input" className="block font-mono text-xs font-bold text-slate-800">
                  repo_root
                </label>
                <div className="text-xs text-slate-500">
                  Leave empty to use <code className="font-mono">.env</code>{' '}
                  (<code className="font-mono">{runtime?.envRepoRoot ?? 'C:\\Ftp Services'}</code>), or choose an absolute directory path on the server.
                </div>
                {runtime?.effectiveRepoRoot && (
                  <div className="mt-1 text-[11px] text-slate-500">
                    Active root: <code className="font-mono font-semibold text-slate-700">{runtime.effectiveRepoRoot}</code>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  id="repo-root-input"
                  type="text"
                  value={draftRepoRoot}
                  onChange={(e) => {
                    setDraftRepoRoot(e.target.value);
                    setRepoRootModified(true);
                  }}
                  placeholder={runtime?.envRepoRoot ?? 'C:\\Ftp Services'}
                  className="w-72 rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-xs focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                />
                <button
                  type="button"
                  onClick={() => setPickerOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  <FolderOpen className="h-3.5 w-3.5" /> Browse Server...
                </button>
                {draftRepoRoot.trim() !== '' && (
                  <button
                    type="button"
                    onClick={() => {
                      setDraftRepoRoot('');
                      setRepoRootModified(true);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> Reset Default
                  </button>
                )}
              </div>
            </div>

            {repoRootModified && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs text-amber-800">
                Saving a new root folder immediately rescans the folder registry and revokes active client download sessions. Existing client assignments are preserved if you switch back later.
              </div>
            )}
          </div>
        </section>

        {/* System Branding */}
        <section className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
          <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-5 py-3.5">
            <ImageIcon className="h-4 w-4 text-blue-700" />
            <div>
              <h2 className="text-sm font-bold text-slate-900">System Branding</h2>
              <p className="text-xs text-slate-500">
                Customize the platform name and logo image displayed across the login screen, admin portal, client portal, and browser tab
              </p>
            </div>
          </div>

          <div className="divide-y divide-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-4 p-5">
              <div className="max-w-lg">
                <label htmlFor="system-name-input" className="block font-mono text-xs font-bold text-slate-800">
                  system_name
                </label>
                <div className="text-xs text-slate-500">
                  Platform display name shown in headers, login screen, and browser tab title (1–80 characters)
                </div>
              </div>
              <input
                id="system-name-input"
                type="text"
                required
                maxLength={80}
                value={systemName}
                onChange={(e) => setSystemName(e.target.value)}
                placeholder="BursaBrowser"
                className="w-64 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 p-5">
              <div className="flex items-center gap-4">
                <SystemBrandMark
                  systemName={systemName.trim() || 'BursaBrowser'}
                  imageUrl={previewImageUrl}
                  size="lg"
                />
                <div>
                  <div className="font-mono text-xs font-bold text-slate-800">system_image</div>
                  <div className="text-xs text-slate-500">
                    PNG, JPEG, WebP, GIF, ICO, or SVG up to 512 KB (also used as favicon)
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400">
                    {selectedFileName
                      ? `Selected: ${selectedFileName} (unsaved)`
                      : imageModified && !draftSystemImage
                        ? 'Reset to default icon (unsaved)'
                        : draftSystemImage
                          ? 'Custom image active'
                          : 'Using default shield icon'}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif,image/x-icon,image/svg+xml,.ico"
                  onChange={handleImagePick}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  <Upload className="h-3.5 w-3.5" /> Upload Image
                </button>
                {(draftSystemImage || branding.hasCustomImage) && (
                  <button
                    type="button"
                    onClick={handleResetImage}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> Reset Default
                  </button>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Deployment Ports */}
        <section className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <Network className="h-4 w-4 text-blue-700" />
              <div>
                <h2 className="text-sm font-bold text-slate-900">Deployment Ports</h2>
                <p className="text-xs text-slate-500">
                  Configure internal application listening port and external reverse-proxy/firewall ports
                </p>
              </div>
            </div>
            {runtime?.activePort && (
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  restartNeeded
                    ? 'bg-amber-100 text-amber-800'
                    : 'bg-emerald-100 text-emerald-800'
                }`}
              >
                {restartNeeded
                  ? `Active Port: ${runtime.activePort} (Restart required for ${savedAppPort})`
                  : `Active Port: ${runtime.activePort}`}
              </span>
            )}
          </div>

          <div className="divide-y divide-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-4 p-5">
              <div className="max-w-lg">
                <label htmlFor="deploy-app-port" className="block font-mono text-xs font-bold text-slate-800">
                  deploy_app_port
                </label>
                <div className="text-xs text-slate-500">
                  Internal Node.js/Fastify HTTP application listening port (takes effect on service restart)
                </div>
              </div>
              <input
                id="deploy-app-port"
                type="number"
                min={1}
                max={65535}
                required
                value={deployPorts.deploy_app_port}
                onChange={(e) =>
                  setDeployPorts((p) => ({ ...p, deploy_app_port: e.target.value }))
                }
                className="w-48 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-mono"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 p-5">
              <div className="max-w-lg">
                <label htmlFor="deploy-https-port" className="block font-mono text-xs font-bold text-slate-800">
                  deploy_https_port
                </label>
                <div className="text-xs text-slate-500">
                  External HTTPS port for TLS reverse proxy (Caddy/IIS) and Windows Firewall rules
                </div>
              </div>
              <input
                id="deploy-https-port"
                type="number"
                min={1}
                max={65535}
                required
                value={deployPorts.deploy_https_port}
                onChange={(e) =>
                  setDeployPorts((p) => ({ ...p, deploy_https_port: e.target.value }))
                }
                className="w-48 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-mono"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 p-5">
              <div className="max-w-lg">
                <label htmlFor="deploy-http-port" className="block font-mono text-xs font-bold text-slate-800">
                  deploy_http_port
                </label>
                <div className="text-xs text-slate-500">
                  External HTTP port for reverse proxy / HTTPS redirect
                </div>
              </div>
              <input
                id="deploy-http-port"
                type="number"
                min={1}
                max={65535}
                required
                value={deployPorts.deploy_http_port}
                onChange={(e) =>
                  setDeployPorts((p) => ({ ...p, deploy_http_port: e.target.value }))
                }
                className="w-48 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-mono"
              />
            </div>

            <div className="bg-slate-50/70 p-5 space-y-3">
              <div className="text-xs font-semibold text-slate-700">
                Generated Deployment Configuration Snippets
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="rounded-lg border border-slate-200 bg-white p-3">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      Windows Firewall (PowerShell)
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText('fw', firewallCmd)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 hover:underline"
                    >
                      {copiedSnippet === 'fw' ? (
                        <>
                          <Check className="h-3 w-3" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" /> Copy
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="overflow-x-auto text-[11px] font-mono text-slate-700 whitespace-pre-wrap break-all">
                    {firewallCmd}
                  </pre>
                </div>

                <div className="rounded-lg border border-slate-200 bg-white p-3">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      IIS ARR Rewrite Target
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText('iis', iisTarget)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 hover:underline"
                    >
                      {copiedSnippet === 'iis' ? (
                        <>
                          <Check className="h-3 w-3" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" /> Copy
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="overflow-x-auto text-[11px] font-mono text-slate-700">
                    {iisTarget}
                  </pre>
                  <div className="mt-2 text-[11px] text-slate-500">
                    Caddy upstream: <code className="font-mono">reverse_proxy 127.0.0.1:{appPortNum}</code>
                  </div>
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    Caddyfile Snippet
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText('caddy', caddySnippet)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 hover:underline"
                  >
                    {copiedSnippet === 'caddy' ? (
                      <>
                        <Check className="h-3 w-3" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" /> Copy
                      </>
                    )}
                  </button>
                </div>
                <pre className="overflow-x-auto text-[11px] font-mono text-slate-700">
                  {caddySnippet}
                </pre>
              </div>
            </div>
          </div>
        </section>

        {/* Security & Operational Policies */}
        <section className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
          <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-5 py-3.5">
            <Shield className="h-4 w-4 text-blue-700" />
            <div>
              <h2 className="text-sm font-bold text-slate-900">Security &amp; Operational Policies</h2>
              <p className="text-xs text-slate-500">
                Session lifetimes, lockout thresholds, file-settle windows, and timezone defaults
              </p>
            </div>
          </div>

          <div className="divide-y divide-slate-100">
            {policySettings.map((s) => (
              <div key={s.key} className="flex flex-wrap items-center justify-between gap-4 p-4 px-5">
                <div className="max-w-lg">
                  <div className="font-mono text-xs font-bold text-slate-800">{s.key}</div>
                  <div className="text-xs text-slate-500">{s.description}</div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    Updated (MYT): {formatMalaysiaTime(s.updatedAt)}
                  </div>
                </div>
                {s.key === 'display_timezone' ? (
                  <select
                    value={drafts[s.key] ?? 'Asia/Kuala_Lumpur'}
                    onChange={(e) => setDrafts((d) => ({ ...d, [s.key]: e.target.value }))}
                    className="w-48 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
                  >
                    <option value="Asia/Kuala_Lumpur">Asia/Kuala_Lumpur</option>
                    <option value="UTC">UTC</option>
                  </select>
                ) : (
                  <input
                    type="number"
                    value={drafts[s.key] ?? ''}
                    onChange={(e) => setDrafts((d) => ({ ...d, [s.key]: e.target.value }))}
                    className="w-48 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-mono"
                  />
                )}
              </div>
            ))}
          </div>

          <div className="flex justify-end border-t border-slate-200 bg-slate-50 px-5 py-3.5">
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-60"
            >
              <Save className="h-4 w-4" />
              {saving ? 'Saving...' : 'Save Configuration Changes'}
            </button>
          </div>
        </section>
      </form>

      <RootFolderPickerModal
        isOpen={pickerOpen}
        initialPath={draftRepoRoot.trim() || runtime?.effectiveRepoRoot || ''}
        confirmLabel="Use This Folder"
        onClose={() => setPickerOpen(false)}
        onConfirm={(selectedPath) => {
          setDraftRepoRoot(selectedPath);
          setRepoRootModified(true);
          setPickerOpen(false);
        }}
      />
    </div>
  );
}
