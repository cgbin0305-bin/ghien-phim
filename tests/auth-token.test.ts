import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  hashPassword,
  verifyPassword,
  signAdminToken,
  verifyAdminToken,
} from "@/lib/auth-token";

describe("auth-token — băm mật khẩu scrypt & phiên HMAC 0ms", () => {
  const originalSecret = process.env.AUTH_SECRET;

  beforeEach(() => {
    process.env.AUTH_SECRET = "test-secret-for-ghien-phim-at-least-32-chars";
  });

  afterEach(() => {
    process.env.AUTH_SECRET = originalSecret;
  });

  it("băm và xác minh mật khẩu chính xác, chống trùng salt", () => {
    const h1 = hashPassword("MatKhauSieuManh!2026");
    const h2 = hashPassword("MatKhauSieuManh!2026");
    expect(h1).not.toBe(h2);
    expect(verifyPassword("MatKhauSieuManh!2026", h1)).toBe(true);
    expect(verifyPassword("SaiMatKhau", h1)).toBe(false);
    expect(verifyPassword("MatKhauSieuManh!2026", "invalid-format")).toBe(false);
  });

  it("ký và xác minh token phiên Admin ngay trong bộ nhớ mà không cần mạng", () => {
    const token = signAdminToken({
      userId: "550e8400-e29b-41d4-a716-446655440000",
      email: "admin@ghienphim.vn",
      displayName: "Trưởng Lão",
      role: "admin",
    });

    const verified = verifyAdminToken(token);
    expect(verified).not.toBeNull();
    expect(verified?.sub).toBe("550e8400-e29b-41d4-a716-446655440000");
    expect(verified?.email).toBe("admin@ghienphim.vn");
    expect(verified?.role).toBe("admin");
  });

  it("từ chối token bị giả mạo chữ ký hoặc sửa payload", () => {
    const token = signAdminToken({
      userId: "550e8400-e29b-41d4-a716-446655440000",
      email: "viewer@ghienphim.vn",
      displayName: null,
      role: "viewer",
    });

    const [payloadPart, sigPart] = token.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({
        sub: "550e8400-e29b-41d4-a716-446655440000",
        email: "viewer@ghienphim.vn",
        name: null,
        role: "admin",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).toString("base64url");

    expect(verifyAdminToken(`${forgedPayload}.${sigPart}`)).toBeNull();
    expect(verifyAdminToken(`${payloadPart}.chukysai`)).toBeNull();
    expect(verifyAdminToken("")).toBeNull();
  });
});
