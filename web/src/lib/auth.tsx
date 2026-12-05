import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { ApiError, get, post } from './api';

export interface Me {
  user: { id: string; email: string; name: string; phone: string | null; mfa_enabled: boolean; partner_id: string | null; customer_id: string | null;
    org_name: string; org_code: string; is_demo: boolean; partner_name: string | null; customer_name: string | null };
  roles: string[];
  permissions: string[];
  mfaPending?: boolean;
}

interface AuthState {
  me: Me | null;
  loading: boolean;
  can: (...perms: string[]) => boolean;
  kind: 'internal' | 'partner' | 'customer' | null;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthState>(null as any);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    try { setMe(await get<Me>('/api/auth/me')); }
    catch (e) { if (e instanceof ApiError && e.status === 401) setMe(null); else throw e; }
    finally { setLoading(false); }
  }, []);
  useEffect(() => {
    void refresh();
    const onUnauth = () => setMe(null);
    window.addEventListener('aiec:unauthorized', onUnauth);
    return () => window.removeEventListener('aiec:unauthorized', onUnauth);
  }, [refresh]);
  const logout = async () => { await post('/api/auth/logout').catch(() => {}); setMe(null); };
  const perms = new Set(me?.permissions ?? []);
  const can = (...p: string[]) => p.some((x) => perms.has(x));
  const kind = !me ? null : me.user.partner_id ? 'partner' : me.user.customer_id ? 'customer' : 'internal';
  return <Ctx.Provider value={{ me, loading, can, kind, refresh, logout }}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);
