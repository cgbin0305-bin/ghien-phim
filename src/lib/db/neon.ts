import "server-only";
import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import { getDatabaseUrl } from "@/lib/env";

let cachedUrl: string | null = null;
let cachedSql: NeonQueryFunction<false, false> | null = null;

/**
 * Khởi tạo lười (lazy-init) hàm truy vấn SQL cho Vercel / Neon Postgres.
 *
 * - An toàn tuyệt đối lúc `next build` (không văng lỗi nếu chưa gắn biến môi trường).
 * - Tái sử dụng kết nối HTTP Keep-Alive nên mỗi truy vấn cùng region chỉ mất ~3–12ms.
 */
export function getSql(): NeonQueryFunction<false, false> {
  const url = getDatabaseUrl();
  if (!url) {
    throw new Error(
      "Chưa cấu hình DATABASE_URL (hoặc POSTGRES_URL). Hãy cài Neon Postgres trên Vercel Marketplace.",
    );
  }
  if (cachedSql && cachedUrl === url) {
    return cachedSql;
  }
  cachedUrl = url;
  cachedSql = neon(url);
  return cachedSql;
}

/**
 * Thực thi truy vấn SQL động có tham số ($1, $2, ...) an toàn chống SQL Injection.
 */
export async function queryRows<T = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const sql = getSql();
  const rows = await sql.query(text, params);
  return rows as unknown as T[];
}
