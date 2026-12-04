/**
 * Runtime configuration detection.
 *
 * The app supports three data backends in priority order:
 *  1. `postgres` (Vercel / Neon Postgres via `DATABASE_URL` or `POSTGRES_URL`) — fastest, recommended.
 *  2. `supabase` (legacy fallback when only `NEXT_PUBLIC_SUPABASE_URL` + `NEXT_PUBLIC_SUPABASE_ANON_KEY` are set).
 *  3. `demo` (in-memory seed data when no database credentials are configured).
 */

export const SITE_TIMEZONE = "Asia/Ho_Chi_Minh";

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Chuỗi kết nối Postgres trên Vercel Marketplace (Neon / Prisma Postgres / Vercel Postgres).
 * Đọc động từ `process.env` để các bài kiểm thử có thể thay đổi biến môi trường lúc runtime.
 */
export function getDatabaseUrl(): string | undefined {
  return (
    clean(process.env.NEON_DATABASE_URL) ||
    clean(process.env.NEON_POSTGRES_URL) ||
    clean(process.env.DATABASE_URL_POOLED) ||
    clean(process.env.DATABASE_URL) ||
    clean(process.env.POSTGRES_URL) ||
    clean(process.env.POSTGRES_PRISMA_URL)
  );
}

/** Chuỗi kết nối trực tiếp không qua pooler (ưu tiên cho script migration). */
export function getDirectDatabaseUrl(): string | undefined {
  return (
    clean(process.env.NEON_DATABASE_URL_UNPOOLED) ||
    clean(process.env.NEON_POSTGRES_URL_NON_POOLING) ||
    clean(process.env.DATABASE_URL_UNPOOLED) ||
    clean(process.env.POSTGRES_URL_NON_POOLING) ||
    getDatabaseUrl()
  );
}

const supabaseUrl = clean(process.env.NEXT_PUBLIC_SUPABASE_URL);
const supabaseAnonKey = clean(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
const serviceRoleKey = clean(process.env.SUPABASE_SERVICE_ROLE_KEY);

export const hasPostgresConfig = Boolean(getDatabaseUrl());

export const hasSupabaseConfig = Boolean(supabaseUrl && supabaseAnonKey);

export const hasDatabaseConfig = hasPostgresConfig || hasSupabaseConfig;

export const hasServiceRoleKey = Boolean(serviceRoleKey);

export const siteConfig = {
  url: supabaseUrl,
  anonKey: supabaseAnonKey,
  serviceRoleKey,
};

export type DataMode = "postgres" | "supabase" | "demo";

export function getDataMode(): DataMode {
  if (getDatabaseUrl()) return "postgres";
  if (clean(process.env.NEXT_PUBLIC_SUPABASE_URL) && clean(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)) {
    return "supabase";
  }
  return "demo";
}

export const isDemoMode = !hasDatabaseConfig;

/**
 * Lấy URL gốc chuẩn của website một cách an toàn tuyệt đối.
 */
export function getSiteUrl(): string {
  const customUrl = clean(process.env.NEXT_PUBLIC_SITE_URL);
  if (customUrl) {
    try {
      const normalized =
        customUrl.startsWith("http://") || customUrl.startsWith("https://")
          ? customUrl
          : `https://${customUrl}`;
      return new URL(normalized).origin;
    } catch {
      // Bỏ qua nếu giá trị chuỗi không phân tích được
    }
  }

  const vercelUrl =
    clean(process.env.VERCEL_PROJECT_PRODUCTION_URL) ||
    clean(process.env.NEXT_PUBLIC_VERCEL_URL) ||
    clean(process.env.VERCEL_URL);

  if (vercelUrl) {
    try {
      const normalized =
        vercelUrl.startsWith("http://") || vercelUrl.startsWith("https://")
          ? vercelUrl
          : `https://${vercelUrl}`;
      return new URL(normalized).origin;
    } catch {
      // Bỏ qua
    }
  }

  return "http://localhost:3000";
}

/**
 * Lấy đối tượng URL gốc cho metadataBase.
 */
export function getSiteUrlObject(): URL {
  return new URL(getSiteUrl());
}
