import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { getDataMode } from "@/lib/env";
import { ADMIN_SESSION_COOKIE, verifyAdminToken } from "@/lib/auth-token";

export interface AdminSession {
  userId: string;
  email: string | null;
  displayName: string | null;
  role: "admin" | "viewer";
}

const SESSION_TTL_MS = 45_000;

interface CachedSessionEntry {
  session: AdminSession | null;
  expiresAt: number;
}

const globalAuth = globalThis as typeof globalThis & {
  __gheienPhimAdminSessionCache?: Map<string, CachedSessionEntry>;
};

const sessionCache: Map<string, CachedSessionEntry> =
  (globalAuth.__gheienPhimAdminSessionCache ??= new Map());

/** Xoá cache phiên quản trị (dùng khi đăng xuất hoặc đổi tài khoản). */
export function clearAdminSessionCache(): void {
  sessionCache.clear();
}

async function getSupabaseCookieFingerprint(): Promise<string | null> {
  try {
    const store = await cookies();
    const authCookies = store
      .getAll()
      .filter((c) => c.name.startsWith("sb-") && c.name.includes("auth-token"))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (authCookies.length === 0) return null;
    return authCookies.map((c) => `${c.name}=${c.value}`).join(";");
  } catch {
    return null;
  }
}

/**
 * Xác định phiên quản trị hiện tại:
 *  - Ở chế độ `postgres` (Vercel / Neon): Xác minh chữ ký HMAC của cookie `gp_admin_session`
 *    ngay trong bộ nhớ (~0ms, 0 kết nối mạng!).
 *  - Ở chế độ `supabase` (legacy): Giữ nguyên cơ chế đọc Supabase Auth + cache 45s.
 */
export const getAdminSession = cache(async (): Promise<AdminSession | null> => {
  const mode = getDataMode();
  if (mode === "demo") return null;

  if (mode === "postgres") {
    try {
      const store = await cookies();
      const raw = store.get(ADMIN_SESSION_COOKIE)?.value;
      const verified = verifyAdminToken(raw);
      if (!verified || verified.role !== "admin") return null;
      return {
        userId: verified.sub,
        email: verified.email,
        displayName: verified.name,
        role: "admin",
      };
    } catch {
      return null;
    }
  }

  // Fallback legacy: Supabase Auth
  const fingerprint = await getSupabaseCookieFingerprint();
  if (!fingerprint) return null;

  const now = Date.now();
  const cached = sessionCache.get(fingerprint);
  if (cached && cached.expiresAt > now) {
    return cached.session;
  }

  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    sessionCache.delete(fingerprint);
    return null;
  }

  const { data: profile, error } = await supabase
    .from("profiles")
    .select("id, email, display_name, role")
    .eq("id", user.id)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!profile) {
    sessionCache.set(fingerprint, { session: null, expiresAt: now + 10_000 });
    return null;
  }

  const role = (profile as { role: string }).role;
  if (role !== "admin") {
    sessionCache.set(fingerprint, { session: null, expiresAt: now + 10_000 });
    return null;
  }

  const session: AdminSession = {
    userId: (profile as { id: string }).id,
    email: (profile as { email: string | null }).email ?? user.email ?? null,
    displayName: (profile as { display_name: string | null }).display_name ?? null,
    role: "admin",
  };

  if (sessionCache.size > 100) {
    sessionCache.clear();
  }
  sessionCache.set(fingerprint, { session, expiresAt: now + SESSION_TTL_MS });

  return session;
});

/** Throws when there is no admin session. Use at the top of every admin action. */
export async function requireAdmin(): Promise<AdminSession> {
  const session = await getAdminSession();
  if (!session) {
    throw new Error("Bạn không có quyền truy cập khu vực quản trị.");
  }
  return session;
}
