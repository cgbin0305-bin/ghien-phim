import { type NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";

/**
 * Middleware cực nhẹ:
 *  - Khi chạy trên Vercel / Neon Postgres (`DATABASE_URL`): Phiên Admin dùng cookie
 *    JWT ký HMAC (`gp_admin_session`) tự xác thực 0ms ở Server Component, nên
 *    Middleware đi thẳng `NextResponse.next()` ngay lập tức với độ trễ = 0ms!
 *  - Chỉ khi đang chạy chế độ Supabase cũ VÀ request thực sự mang cookie `sb-*-auth-token`
 *    thì mới làm mới token Supabase.
 */
function hasSupabaseSessionCookie(request: NextRequest): boolean {
  return request.cookies
    .getAll()
    .some(({ name }) => name.startsWith("sb-") && name.includes("auth-token"));
}

function hasPostgresEnv(): boolean {
  return Boolean(
    process.env.NEON_DATABASE_URL?.trim() ||
      process.env.NEON_POSTGRES_URL?.trim() ||
      process.env.DATABASE_URL_POOLED?.trim() ||
      process.env.DATABASE_URL?.trim() ||
      process.env.POSTGRES_URL?.trim(),
  );
}

export async function middleware(request: NextRequest) {
  // Chế độ Vercel / Neon Postgres: 0ms overhead cho cả khách xem phim lẫn Admin!
  if (hasPostgresEnv()) {
    return NextResponse.next({ request });
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  // Demo mode, hoặc khách vãng lai không có phiên Supabase: trả về ngay lập tức.
  if (!url || !anonKey || !hasSupabaseSessionCookie(request)) {
    return NextResponse.next({ request });
  }

  let response = NextResponse.next({ request });

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => {
          request.cookies.set(name, value);
        });
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => {
          response.cookies.set(name, value, options);
        });
      },
    },
  });

  await supabase.auth.getUser();

  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|api/poster|.*\\.(?:svg|png|jpg|jpeg|gif|webp|avif)$).*)",
  ],
};
