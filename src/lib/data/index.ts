import "server-only";
import { cache } from "react";
import type { DataStore } from "@/lib/data/types";
import { createDemoStore } from "@/lib/data/demo-store";
import { getDataMode } from "@/lib/env";

let demoStore: DataStore | null = null;
let cachedPublicPostgresStore: DataStore | null = null;
let cachedAdminPostgresStore: DataStore | null = null;

// Xoá instance cũ trên globalThis (nếu có từ phiên HMR trước) để tránh giữ closure cũ
const globalStore = globalThis as typeof globalThis & {
  __gheienPhimPublicStore?: DataStore;
};
delete globalStore.__gheienPhimPublicStore;

export async function getStore(): Promise<DataStore> {
  const mode = getDataMode();

  if (mode === "demo") {
    if (!demoStore) demoStore = createDemoStore();
    return demoStore;
  }

  if (mode === "postgres") {
    if (!cachedAdminPostgresStore) {
      const [{ getNeonStore }, { createCachedAdminStore }] = await Promise.all([
        import("@/lib/data/neon-store"),
        import("@/lib/data/admin-cache"),
      ]);
      cachedAdminPostgresStore = createCachedAdminStore(getNeonStore());
    }
    return cachedAdminPostgresStore;
  }

  const [{ getSupabaseStore }, { createCachedAdminStore }] = await Promise.all([
    import("@/lib/data/supabase-store"),
    import("@/lib/data/admin-cache"),
  ]);
  const rawStore = await getSupabaseStore();
  return createCachedAdminStore(rawStore);
}

/**
 * Returns a store for read-only contexts.
 */
export async function getReadOnlyStore(): Promise<DataStore> {
  return getPublicStore();
}

/**
 * Store cho toàn bộ các trang công khai (`/`, `/phim`, `/phim/[slug]`, `/xem/...`, `/lich-chieu`, `/bai-viet`).
 *
 * - Không bao giờ đụng tới `cookies()` nên giữ nguyên khả năng Static / ISR của Next.js.
 * - Khi dùng Vercel / Neon Postgres (`mode === "postgres"`), kết hợp truy vấn SQL 1-vòng
 *   cùng cache 2 tầng (RAM SWR 0ms + Vercel Data Cache toàn cầu).
 */
export const getPublicStore = cache(async function getPublicStore(): Promise<DataStore> {
  const mode = getDataMode();

  if (mode === "demo") {
    if (!demoStore) demoStore = createDemoStore();
    return demoStore;
  }

  if (mode === "postgres") {
    if (!cachedPublicPostgresStore) {
      const [{ getNeonStore }, { createCachedPublicStore }] = await Promise.all([
        import("@/lib/data/neon-store"),
        import("@/lib/data/cached-public-store"),
      ]);
      cachedPublicPostgresStore = createCachedPublicStore(getNeonStore());
    }
    return cachedPublicPostgresStore;
  }

  const { getPublicSupabaseStore } = await import("@/lib/data/supabase-store");
  const { createCachedPublicStore } = await import("@/lib/data/cached-public-store");
  return createCachedPublicStore(getPublicSupabaseStore());
});
