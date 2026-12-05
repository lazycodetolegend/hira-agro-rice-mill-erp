import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { apiFetch, ApiError, setAuthToken, getAuthToken, getOrCreateDeviceKey } from '../api/client';
import {
  saveEncryptedSession,
  loadEncryptedSession,
  clearOfflineSession,
  clearApiCache,
  hasOfflinePin,
  verifyOfflinePin,
} from '../offline/db';
import { useI18n } from './I18nContext';

export interface UserInfo {
  id: string;
  username: string;
  fullName: string;
  preferredLang: 'en' | 'hi' | 'mr';
  roleId: string;
  roleCode: string;
  roleName: string;
  totpEnabled?: boolean;
  email?: string | null;
  googleEmail?: string | null;
  emailOtpActive?: boolean;
  permissions: string[];
}

export interface TwoFactorChallenge {
  challengeToken: string;
  twoFaType?: 'EMAIL_OTP' | 'TOTP';
  maskedEmail?: string;
  userPreview: { username: string; fullName: string };
}

interface AuthCtx {
  user: UserInfo | null;
  business: any | null;
  deviceId: string | null;
  loading: boolean;
  offlineUnlocked: boolean;
  hasCachedSession: boolean;
  requiresPinForOffline: boolean;
  login: (username: string, password: string, deviceName?: string, rememberMe?: boolean) => Promise<TwoFactorChallenge | null>;
  verify2FA: (challengeToken: string, code: string) => Promise<void>;
  resendOtp: (challengeToken: string) => Promise<{ maskedEmail: string }>;
  loginWithGoogle: (idToken: string, deviceName?: string, rememberMe?: boolean) => Promise<TwoFactorChallenge | null>;
  unlockOffline: (pin?: string) => Promise<boolean>;
  logout: () => Promise<void>;
  refreshSession: () => Promise<void>;
  hasPerm: (perm: string) => boolean;
}

const Ctx = createContext<AuthCtx>(null as any);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { setLang } = useI18n();
  const [user, setUser] = useState<UserInfo | null>(null);
  const [business, setBusiness] = useState<any | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [offlineUnlocked, setOfflineUnlocked] = useState(false);
  const [hasCachedSession, setHasCachedSession] = useState(false);
  const [requiresPinForOffline, setRequiresPinForOffline] = useState(false);

  const applyAuthenticatedResponse = useCallback(
    async (data: any) => {
      const remember = data.rememberMe !== false;
      setAuthToken(data.token, remember);
      if (data.business?.id || data.user?.id) {
        localStorage.setItem('rm_scope_id', data.business?.id || data.user?.id);
      }
      setUser(data.user);
      setBusiness(data.business);
      setDeviceId(data.deviceId);
      setOfflineUnlocked(false);
      if (data.user?.preferredLang) setLang(data.user.preferredLang);
      if (remember) {
        await saveEncryptedSession({
          token: data.token,
          user: data.user,
          business: data.business,
          deviceId: data.deviceId,
        });
        setHasCachedSession(true);
      } else {
        await clearOfflineSession();
        setHasCachedSession(false);
      }
      setRequiresPinForOffline(await hasOfflinePin());
    },
    [setLang]
  );

  const refreshSession = useCallback(async () => {
    const remembered = localStorage.getItem('rm_remember') === '1';
    const cached = remembered ? await loadEncryptedSession() : null;
    let token = getAuthToken();
    if (!token && remembered && cached?.token) {
      token = cached.token;
      setAuthToken(token, true);
    }

    setHasCachedSession(Boolean(cached?.user));
    const pinNeeded = await hasOfflinePin();
    setRequiresPinForOffline(pinNeeded);

    if (!token) {
      setLoading(false);
      return;
    }

    const pinSatisfied = !pinNeeded || sessionStorage.getItem('rm_pin_unlocked') === '1';

    // Immediately keep remembered user logged in (0ms load, even offline or during server cold start)
    if (cached?.user && pinSatisfied) {
      setUser(cached.user);
      setBusiness(cached.business);
      setDeviceId(cached.deviceId);
      if (cached.user?.preferredLang) setLang(cached.user.preferredLang);
      setLoading(false);
    }

    if (navigator.onLine) {
      try {
        const data = await apiFetch('/auth/me');
        setUser(data.user);
        setBusiness(data.business);
        setDeviceId(data.deviceId);
        setOfflineUnlocked(false);
        if (data.user?.preferredLang) setLang(data.user.preferredLang);
        if (remembered) {
          await saveEncryptedSession({ token, user: data.user, business: data.business, deviceId: data.deviceId });
        }
      } catch (err) {
        // ONLY sign out when the server explicitly rejects/revokes the session (HTTP 401)
        if (err instanceof ApiError && err.status === 401) {
          setAuthToken(null);
          sessionStorage.removeItem('rm_pin_unlocked');
          await clearOfflineSession();
          setHasCachedSession(false);
          setUser(null);
          setBusiness(null);
          setDeviceId(null);
        } else if (cached?.user && pinSatisfied) {
          setUser(cached.user);
          setBusiness(cached.business);
          setDeviceId(cached.deviceId);
          setOfflineUnlocked(true);
        }
      }
    } else if (cached?.user && pinSatisfied) {
      setUser(cached.user);
      setBusiness(cached.business);
      setDeviceId(cached.deviceId);
      setOfflineUnlocked(true);
    }
    setLoading(false);
  }, [setLang]);

  useEffect(() => {
    refreshSession();
  }, [refreshSession]);

  const login = async (
    username: string,
    password: string,
    deviceName?: string,
    rememberMe = true
  ): Promise<TwoFactorChallenge | null> => {
    const deviceKey = getOrCreateDeviceKey();
    const data = await apiFetch('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username,
        password,
        deviceKey,
        deviceName: deviceName || navigator.userAgent.slice(0, 40),
        platform: navigator.platform || 'web',
        rememberMe,
      }),
    });
    if (data.requires2FA) {
      return {
        challengeToken: data.challengeToken,
        twoFaType: data.twoFaType,
        maskedEmail: data.maskedEmail,
        userPreview: data.userPreview,
      };
    }
    await applyAuthenticatedResponse(data);
    return null;
  };

  const verify2FA = async (challengeToken: string, code: string) => {
    const data = await apiFetch('/auth/verify-2fa', {
      method: 'POST',
      body: JSON.stringify({ challengeToken, code }),
    });
    await applyAuthenticatedResponse(data);
  };

  const resendOtp = async (challengeToken: string) => {
    return apiFetch<{ ok: boolean; maskedEmail: string }>('/auth/resend-otp', {
      method: 'POST',
      body: JSON.stringify({ challengeToken }),
    });
  };

  const loginWithGoogle = async (
    idToken: string,
    deviceName?: string,
    rememberMe = true
  ): Promise<TwoFactorChallenge | null> => {
    const deviceKey = getOrCreateDeviceKey();
    const data = await apiFetch('/auth/google', {
      method: 'POST',
      body: JSON.stringify({
        idToken,
        deviceKey,
        deviceName: deviceName || navigator.userAgent.slice(0, 40),
        platform: navigator.platform || 'web',
        rememberMe,
      }),
    });
    if (data.requires2FA) {
      return {
        challengeToken: data.challengeToken,
        twoFaType: data.twoFaType,
        maskedEmail: data.maskedEmail,
        userPreview: data.userPreview,
      };
    }
    await applyAuthenticatedResponse(data);
    return null;
  };

  const unlockOffline = async (pin?: string): Promise<boolean> => {
    const pinRequired = await hasOfflinePin();
    if (pinRequired) {
      const ok = await verifyOfflinePin(pin || '');
      if (!ok) return false;
      sessionStorage.setItem('rm_pin_unlocked', '1');
    }
    const cached = await loadEncryptedSession();
    if (cached?.user) {
      if (cached.token) setAuthToken(cached.token, true);
      setUser(cached.user);
      setBusiness(cached.business);
      setDeviceId(cached.deviceId);
      setOfflineUnlocked(true);
      return true;
    }
    return false;
  };

  const logout = async () => {
    if (navigator.onLine && getAuthToken()) {
      await apiFetch('/auth/logout', { method: 'POST' }).catch(() => {});
    }
    setAuthToken(null);
    localStorage.removeItem('rm_scope_id');
    sessionStorage.removeItem('rm_pin_unlocked');
    await clearOfflineSession();
    await clearApiCache();
    setHasCachedSession(false);
    setUser(null);
    setBusiness(null);
    setDeviceId(null);
  };

  const hasPerm = (perm: string) => {
    if (!user) return false;
    return user.roleCode === 'OWNER_ADMIN' || user.permissions.includes(perm);
  };

  return (
    <Ctx.Provider
      value={{
        user,
        business,
        deviceId,
        loading,
        offlineUnlocked,
        hasCachedSession,
        requiresPinForOffline,
        login,
        verify2FA,
        resendOtp,
        loginWithGoogle,
        unlockOffline,
        logout,
        refreshSession,
        hasPerm,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useAuth() {
  return useContext(Ctx);
}
