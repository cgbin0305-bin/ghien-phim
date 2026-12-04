import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { getDatabaseUrl } from "@/lib/env";

export const ADMIN_SESSION_COOKIE = "gp_admin_session";
export const ADMIN_SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 14; // 14 ngày

export interface SignedAdminPayload {
  sub: string;
  email: string;
  name: string | null;
  role: "admin" | "viewer";
  exp: number;
}

/**
 * Khoá ký phiên quản trị:
 *  - Ưu tiên biến `AUTH_SECRET` (chuẩn bảo mật cao nhất).
 *  - Nếu chưa khai báo riêng, dẫn xuất một khoá HMAC ổn định từ `DATABASE_URL`
 *    (vốn là bí mật chỉ nằm ở Server) để web chạy ngay sau `vercel integration add neon`
 *    mà không bắt người dùng cấu hình thủ công thêm biến phụ.
 */
function getSigningSecret(): string {
  const explicit = process.env.AUTH_SECRET?.trim();
  if (explicit && explicit.length >= 16) {
    return explicit;
  }
  const dbUrl = getDatabaseUrl();
  if (dbUrl) {
    return createHmac("sha256", "ghien-phim-admin-token-v1").update(dbUrl).digest("hex");
  }
  return "ghien-phim-dev-fallback-secret-do-not-use-in-prod";
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

/**
 * Băm mật khẩu an toàn bằng thuật toán `scrypt` tích hợp sẵn trong Node.js.
 * Định dạng lưu DB: `scrypt$<saltHex>$<hashHex>`
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

/**
 * Kiểm tra mật khẩu hằng thời gian (timing-safe) chống tấn công đo độ trễ.
 */
export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) return false;
  try {
    const expected = Buffer.from(hashHex, "hex");
    const actual = scryptSync(password, salt, expected.length);
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * Ký token phiên quản trị (HMAC-SHA256) — xác thực 0ms không cần gọi DB hay Auth server.
 */
export function signAdminToken(user: {
  userId: string;
  email: string;
  displayName: string | null;
  role: "admin" | "viewer";
}): string {
  const payload: SignedAdminPayload = {
    sub: user.userId,
    email: user.email,
    name: user.displayName,
    role: user.role,
    exp: Math.floor(Date.now() / 1000) + ADMIN_SESSION_MAX_AGE_SECONDS,
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = createHmac("sha256", getSigningSecret())
    .update(encodedPayload)
    .digest("base64url");
  return `${encodedPayload}.${signature}`;
}

/**
 * Xác minh chữ ký và hạn dùng của token quản trị ngay trong RAM (~0.02ms).
 */
export function verifyAdminToken(token: string | undefined | null): SignedAdminPayload | null {
  if (!token) return null;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return null;

  const encodedPayload = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  if (!encodedPayload || !providedSig) return null;

  try {
    const expectedSig = createHmac("sha256", getSigningSecret())
      .update(encodedPayload)
      .digest("base64url");

    const a = Buffer.from(providedSig, "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return null;
    }

    const payload = JSON.parse(base64UrlDecode(encodedPayload).toString("utf8")) as SignedAdminPayload;
    if (!payload.sub || !payload.email || typeof payload.exp !== "number") {
      return null;
    }
    if (payload.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}
