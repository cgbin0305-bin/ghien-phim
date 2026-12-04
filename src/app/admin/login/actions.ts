"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { clearAdminSessionCache } from "@/lib/auth";
import {
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSION_MAX_AGE_SECONDS,
  hashPassword,
  signAdminToken,
  verifyPassword,
} from "@/lib/auth-token";
import { getDataMode } from "@/lib/env";

const loginSchema = z.object({
  email: z.string().trim().min(1, "Vui lòng nhập email.").email("Email không hợp lệ."),
  password: z.string().min(1, "Vui lòng nhập mật khẩu."),
});

export interface LoginState {
  error?: string;
}

/**
 * Hỗ trợ đăng nhập nhanh bằng biến môi trường `ADMIN_EMAIL` + `ADMIN_PASSWORD`
 * (hoặc kiểm tra từ bảng `admin_users` trên Vercel / Neon Postgres).
 * Nếu `ADMIN_EMAIL` + `ADMIN_PASSWORD` khớp mà bảng `admin_users` chưa có dòng đó,
 * tự động đồng bộ vào DB để tiện quản trị về sau.
 */
async function authenticateWithPostgres(
  email: string,
  password: string,
): Promise<{
  ok: true;
  user: { userId: string; email: string; displayName: string | null; role: "admin" | "viewer" };
} | { ok: false; error: string }> {
  const { getSql } = await import("@/lib/db/neon");
  const sql = getSql();
  const normalizedEmail = email.trim().toLowerCase();

  try {
    const rows = await sql`
      select id, email, password_hash, display_name, role
      from public.admin_users
      where lower(email) = ${normalizedEmail}
      limit 1
    `;
    const row = rows[0] as
      | {
          id: string;
          email: string;
          password_hash: string;
          display_name: string | null;
          role: "admin" | "viewer";
        }
      | undefined;

    if (row) {
      if (!verifyPassword(password, row.password_hash)) {
        return { ok: false, error: "Email hoặc mật khẩu không đúng." };
      }
      if (row.role !== "admin") {
        return { ok: false, error: "Tài khoản này không có quyền quản trị." };
      }
      return {
        ok: true,
        user: {
          userId: row.id,
          email: row.email,
          displayName: row.display_name,
          role: row.role,
        },
      };
    }
  } catch (err) {
    // Nếu bảng admin_users chưa được khởi tạo mà có cấu hình ADMIN_EMAIL/ADMIN_PASSWORD thì vẫn cho phép cứu hộ
    const envEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
    const envPass = process.env.ADMIN_PASSWORD;
    if (envEmail && envPass && normalizedEmail === envEmail && password === envPass) {
      return {
        ok: true,
        user: {
          userId: "00000000-0000-4000-8000-000000000001",
          email: envEmail,
          displayName: "Quản trị viên",
          role: "admin",
        },
      };
    }
    const msg = err instanceof Error ? err.message : "";
    if (/relation .*admin_users.* does not exist/i.test(msg)) {
      return {
        ok: false,
        error:
          "Bảng admin_users chưa được khởi tạo. Hãy chạy lệnh `npm run db:setup` hoặc cấu hình ADMIN_EMAIL / ADMIN_PASSWORD.",
      };
    }
    return { ok: false, error: "Không kết nối được cơ sở dữ liệu." };
  }

  // Fallback: nếu chưa có tài khoản trong DB nhưng người dùng đã khai báo ADMIN_EMAIL + ADMIN_PASSWORD trên Vercel
  const envEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const envPass = process.env.ADMIN_PASSWORD;
  if (envEmail && envPass && normalizedEmail === envEmail && password === envPass) {
    try {
      const pwHash = hashPassword(password);
      const inserted = await sql`
        insert into public.admin_users (email, password_hash, display_name, role)
        values (${envEmail}, ${pwHash}, 'Quản trị viên', 'admin')
        on conflict (email) do update set password_hash = excluded.password_hash, role = 'admin'
        returning id, email, display_name, role
      `;
      const u = inserted[0] as { id: string; email: string; display_name: string | null; role: "admin" };
      return {
        ok: true,
        user: {
          userId: u.id,
          email: u.email,
          displayName: u.display_name,
          role: u.role,
        },
      };
    } catch {
      return {
        ok: true,
        user: {
          userId: "00000000-0000-4000-8000-000000000001",
          email: envEmail,
          displayName: "Quản trị viên",
          role: "admin",
        },
      };
    }
  }

  return { ok: false, error: "Email hoặc mật khẩu không đúng." };
}

export async function loginAction(
  _prev: LoginState,
  formData: FormData,
): Promise<LoginState> {
  const mode = getDataMode();
  if (mode === "demo") {
    return {
      error:
        "Chưa cấu hình cơ sở dữ liệu nên chưa thể đăng nhập. Hãy thêm DATABASE_URL (Vercel / Neon Postgres) vào .env.local.",
    };
  }

  const parsed = loginSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
  });

  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Thông tin đăng nhập không hợp lệ." };
  }

  if (mode === "postgres") {
    const auth = await authenticateWithPostgres(parsed.data.email, parsed.data.password);
    if (!auth.ok) {
      return { error: auth.error };
    }

    const token = signAdminToken(auth.user);
    const cookieStore = await cookies();
    cookieStore.set(ADMIN_SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: ADMIN_SESSION_MAX_AGE_SECONDS,
    });

    clearAdminSessionCache();
    redirect("/admin");
  }

  // Legacy Supabase Auth fallback
  const { createClient } = await import("@/lib/supabase/server");
  const supabase = await createClient();

  const { error } = await supabase.auth.signInWithPassword({
    email: parsed.data.email,
    password: parsed.data.password,
  });

  if (error) {
    return { error: "Email hoặc mật khẩu không đúng." };
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "Không xác thực được tài khoản." };
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .maybeSingle();

  if (!profile || (profile as { role: string }).role !== "admin") {
    await supabase.auth.signOut();
    return { error: "Tài khoản này không có quyền quản trị." };
  }

  redirect("/admin");
}

export async function logoutAction() {
  const mode = getDataMode();
  if (mode === "demo") return;

  clearAdminSessionCache();
  const cookieStore = await cookies();
  cookieStore.delete(ADMIN_SESSION_COOKIE);

  if (mode === "supabase") {
    const { createClient } = await import("@/lib/supabase/server");
    const supabase = await createClient();
    await supabase.auth.signOut();
  }

  redirect("/admin/login");
}
