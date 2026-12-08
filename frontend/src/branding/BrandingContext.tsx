import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { SystemBranding } from '@bursabrowser/shared';

const DEFAULT_BRANDING: SystemBranding = {
  systemName: 'BursaBrowser',
  hasCustomImage: false,
  systemImageUrl: null,
  updatedAt: null
};

interface BrandingContextValue {
  branding: SystemBranding;
  refreshBranding: () => Promise<void>;
}

const BrandingContext = createContext<BrandingContextValue>({
  branding: DEFAULT_BRANDING,
  refreshBranding: async () => {}
});

export function BrandingProvider({ children }: { children: ReactNode }) {
  const [branding, setBranding] = useState<SystemBranding>(DEFAULT_BRANDING);

  const refreshBranding = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/system/branding', {
        credentials: 'include',
        cache: 'no-store'
      });
      if (!res.ok) return;
      const data = (await res.json()) as SystemBranding;
      if (data && typeof data.systemName === 'string' && data.systemName.trim()) {
        setBranding(data);
      }
    } catch {
      // Keep current/default branding on transient network errors
    }
  }, []);

  useEffect(() => {
    void refreshBranding();
  }, [refreshBranding]);

  useEffect(() => {
    document.title = `${branding.systemName} — Secure Financial File Distribution`;

    const existingFavicon = document.getElementById('system-favicon') as HTMLLinkElement | null;
    if (branding.systemImageUrl) {
      if (existingFavicon) {
        existingFavicon.href = branding.systemImageUrl;
      } else {
        const link = document.createElement('link');
        link.id = 'system-favicon';
        link.rel = 'icon';
        link.href = branding.systemImageUrl;
        document.head.appendChild(link);
      }
    } else if (existingFavicon) {
      existingFavicon.remove();
    }
  }, [branding.systemName, branding.systemImageUrl]);

  return (
    <BrandingContext.Provider value={{ branding, refreshBranding }}>
      {children}
    </BrandingContext.Provider>
  );
}

export function useBranding(): BrandingContextValue {
  return useContext(BrandingContext);
}
