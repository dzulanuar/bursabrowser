import { useCallback, useEffect, useState } from 'react';
import {
  LayoutDashboard,
  Users,
  Shield,
  FolderTree,
  FileSearch,
  ScrollText,
  Settings,
  LogOut
} from 'lucide-react';
import type { AuthenticatedUser } from '@bursabrowser/shared';
import { apiRequest, setCsrfToken } from './api/client';
import { useBranding } from './branding/BrandingContext';
import { SystemBrandMark } from './components/SystemBrandMark';
import { LoginPage } from './components/LoginPage';
import { ForcePasswordChangeView } from './components/ForcePasswordChangeView';
import { AdminDashboardPage } from './pages/admin/AdminDashboardPage';
import { ClientsPage } from './pages/admin/ClientsPage';
import { AdministratorsPage } from './pages/admin/AdministratorsPage';
import { FolderPermissionsPage } from './pages/admin/FolderPermissionsPage';
import { RepositoryPage } from './pages/admin/RepositoryPage';
import { LogsAndAuditPage } from './pages/admin/LogsAndAuditPage';
import { SystemSettingsPage } from './pages/admin/SystemSettingsPage';
import { ClientPortalPage } from './pages/portal/ClientPortalPage';

type AdminTab =
  | 'dashboard'
  | 'clients'
  | 'administrators'
  | 'folders'
  | 'repository'
  | 'logs'
  | 'settings';

export function App() {
  const { branding } = useBranding();
  const [user, setUser] = useState<AuthenticatedUser | null>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [activeTab, setActiveTab] = useState<AdminTab>('dashboard');

  const refreshMe = useCallback(async () => {
    try {
      const res = await apiRequest<{ user: AuthenticatedUser; permissions: string[] }>(
        '/api/v1/auth/me'
      );
      setUser(res.user);
      setPermissions(res.permissions);
    } catch {
      setUser(null);
      setPermissions([]);
    } finally {
      setCheckingAuth(false);
    }
  }, []);

  useEffect(() => {
    void refreshMe();
  }, [refreshMe]);

  const handleLogout = async () => {
    try {
      await apiRequest('/api/v1/auth/logout', { method: 'POST', body: JSON.stringify({}) });
    } catch {
      // Ignore network errors during logout cleanup
    }
    setCsrfToken(null);
    setUser(null);
    setPermissions([]);
  };

  if (checkingAuth) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-500">
        Verifying session...
      </div>
    );
  }

  if (!user) {
    return (
      <LoginPage
        onSuccess={(loggedInUser) => {
          setUser(loggedInUser);
          void refreshMe();
        }}
      />
    );
  }

  if (user.mustChangePassword) {
    return (
      <ForcePasswordChangeView
        username={user.username}
        onChanged={() => void refreshMe()}
        onLogout={() => void handleLogout()}
      />
    );
  }

  if (user.role === 'client') {
    return <ClientPortalPage user={user} onLogout={() => void handleLogout()} />;
  }

  const isSuperAdmin = user.role === 'super_admin';
  const canDeleteClients = isSuperAdmin || permissions.includes('clients.delete');
  const canAssignFolders =
    isSuperAdmin ||
    (permissions.includes('folders.assign') &&
      user.adminCapabilities.canAssignFolders !== false);

  const navItems: Array<{
    id: AdminTab;
    label: string;
    icon: React.ReactNode;
    visible: boolean;
    badge?: string;
  }> = [
    {
      id: 'dashboard',
      label: 'Dashboard',
      icon: <LayoutDashboard className="h-4 w-4" />,
      visible: true
    },
    {
      id: 'clients',
      label: 'Client Management',
      icon: <Users className="h-4 w-4" />,
      visible: true
    },
    {
      id: 'administrators',
      label: 'Administrators',
      icon: <Shield className="h-4 w-4" />,
      visible: isSuperAdmin
    },
    {
      id: 'folders',
      label: 'Folder Permissions',
      icon: <FolderTree className="h-4 w-4" />,
      visible: true
    },
    {
      id: 'repository',
      label: 'File Repository',
      icon: <FileSearch className="h-4 w-4" />,
      visible: true
    },
    {
      id: 'logs',
      label: 'Logs & Audit Trail',
      icon: <ScrollText className="h-4 w-4" />,
      visible: true
    },
    {
      id: 'settings',
      label: 'System Settings',
      icon: <Settings className="h-4 w-4" />,
      visible: isSuperAdmin
    }
  ];

  return (
    <div className="flex min-h-screen bg-slate-50">
      <aside className="flex w-64 flex-col bg-slate-900 text-slate-100">
        <div className="flex items-center gap-3 border-b border-slate-800 px-5 py-4">
          <SystemBrandMark
            systemName={branding.systemName}
            imageUrl={branding.systemImageUrl}
          />
          <div className="min-w-0">
            <div className="truncate text-sm font-bold tracking-tight">
              {branding.systemName}
            </div>
            <div className="text-[11px] text-slate-400">Administrator Portal</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {navItems
            .filter((item) => item.visible)
            .map((item) => (
              <button
                key={item.id}
                onClick={() => setActiveTab(item.id)}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm transition ${
                  activeTab === item.id
                    ? 'bg-blue-700 font-semibold text-white'
                    : 'text-slate-300 hover:bg-slate-800'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  {item.icon}
                  {item.label}
                </span>
                {item.badge && (
                  <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                    {item.badge}
                  </span>
                )}
              </button>
            ))}
        </nav>

        <div className="border-t border-slate-800 p-4">
          <div className="mb-3">
            <div className="text-xs font-semibold text-white">{user.fullName}</div>
            <div className="text-[11px] text-slate-400">
              @{user.username} · {user.role}
            </div>
          </div>
          <button
            onClick={() => void handleLogout()}
            className="flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            <LogOut className="h-3.5 w-3.5" /> Sign Out
          </button>
        </div>
      </aside>

      <main className="flex-1 p-6 lg:p-8 overflow-y-auto">
        {activeTab === 'dashboard' && <AdminDashboardPage />}
        {activeTab === 'clients' && (
          <ClientsPage canDelete={canDeleteClients} canAssignFolders={canAssignFolders} />
        )}
        {activeTab === 'administrators' && isSuperAdmin && <AdministratorsPage />}
        {activeTab === 'folders' && <FolderPermissionsPage />}
        {activeTab === 'repository' && <RepositoryPage isSuperAdmin={isSuperAdmin} />}
        {activeTab === 'logs' && (
          <LogsAndAuditPage
            isSuperAdmin={isSuperAdmin}
            canExport={isSuperAdmin || permissions.includes('audit.export')}
          />
        )}
        {activeTab === 'settings' && isSuperAdmin && <SystemSettingsPage />}
      </main>
    </div>
  );
}
