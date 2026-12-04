/**
 * Khởi tạo toàn bộ Cơ Sở Dữ Liệu PostgreSQL trên Vercel (Neon Postgres) chỉ với 1 lệnh:
 *
 *   npm run db:setup
 *   npm run db:setup -- admin@domain.com --password MatKhauManh123!
 *
 * Việc script tự động thực hiện:
 *   1. Đọc `DATABASE_URL_UNPOOLED` / `DATABASE_URL` / `POSTGRES_URL` từ `.env.local` hoặc môi trường.
 *   2. Thực thi toàn bộ `db/schema.sql` (tạo bảng, chỉ mục kép O(log N), hàm nguyên tử, trigger).
 *   3. Gieo sẵn 7 thể loại cổ trang chuẩn của Ghiền Phim nếu bảng `genres` đang trống.
 *   4. Tạo hoặc cập nhật tài khoản Quản trị viên (`admin_users`) bằng băm `scrypt` an toàn.
 */

import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, scryptSync } from "node:crypto";
import { Client } from "@neondatabase/serverless";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

function loadEnvFile() {
  for (const name of [".env.local", ".env"]) {
    const path = resolve(ROOT, name);
    if (!existsSync(path)) continue;
    for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (key && !process.env[key]) process.env[key] = value;
    }
  }
}

loadEnvFile();

const connectionString =
  process.env.NEON_DATABASE_URL_UNPOOLED ||
  process.env.NEON_POSTGRES_URL_NON_POOLING ||
  process.env.NEON_DATABASE_URL ||
  process.env.NEON_POSTGRES_URL ||
  process.env.DATABASE_URL_UNPOOLED ||
  process.env.POSTGRES_URL_NON_POOLING ||
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  "";

if (!connectionString) {
  console.error(
    "❌ Thiếu biến môi trường DATABASE_URL (hoặc POSTGRES_URL).\n\n" +
      "Cách lấy trên Vercel:\n" +
      "  1. Mở Vercel Dashboard -> Project -> tab Storage -> Connect Database -> Neon Postgres (chọn Region Singapore `ap-southeast-1`).\n" +
      "  2. Copy biến DATABASE_URL dán vào file `.env.local` (hoặc chạy `npx vercel env pull .env.local`).\n" +
      "  3. Chạy lại: npm run db:setup <email-admin> --password <mat-khau>",
  );
  process.exit(1);
}

function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

function randomPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*";
  const bytes = randomBytes(18);
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

function parseArgs(argv) {
  const emailArg = argv.find((a) => !a.startsWith("--") && a.includes("@"));
  let passwordArg;
  const pwIdx = argv.indexOf("--password");
  if (pwIdx !== -1) passwordArg = argv[pwIdx + 1];
  return {
    email: emailArg || process.env.ADMIN_EMAIL || "",
    password: passwordArg || process.env.ADMIN_PASSWORD || "",
  };
}

const DEFAULT_GENRES = [
  { name: "Cổ trang", slug: "co-trang", description: "Phim cổ trang Trung Hoa", sortOrder: 1 },
  { name: "Tiên hiệp", slug: "tien-hiem", description: "Tu tiên, luyện khí, độ kiếp", sortOrder: 2 },
  { name: "Kiếm hiệp", slug: "kiem-hiep", description: "Giang hồ võ lâm, ân oán tình thù", sortOrder: 3 },
  { name: "Huyền huyễn", slug: "huyen-huyen", description: "Thế giới huyền ảo, dị giới", sortOrder: 4 },
  { name: "Cung đấu", slug: "cung-dau", description: "Hoàng cung, quyền mưu", sortOrder: 5 },
  { name: "Trọng sinh", slug: "trong-sinh", description: "Trùng sinh nghịch thiên cải mệnh", sortOrder: 6 },
  { name: "Xuyên không", slug: "xuyen-khong", description: "Du hành thời không, hệ thống", sortOrder: 7 },
];

const schemaPath = resolve(ROOT, "db", "schema.sql");
const schemaSql = readFileSync(schemaPath, "utf8");

const client = new Client({ connectionString });

try {
  console.log("⏳ Đang kết nối tới Vercel / Neon Postgres...");
  await client.connect();

  console.log("⏳ Đang khởi tạo bảng, chỉ mục tối ưu O(log N) và hàm nguyên tử...");
  await client.query(schemaSql);
  console.log("✅ Đã chạy xong db/schema.sql thành công!");

  const { rows: genreCountRows } = await client.query("select count(*)::int as c from public.genres");
  if (Number(genreCountRows[0]?.c ?? 0) === 0) {
    for (const g of DEFAULT_GENRES) {
      await client.query(
        `insert into public.genres (name, slug, description, sort_order)
         values ($1, $2, $3, $4)
         on conflict (slug) do nothing`,
        [g.name, g.slug, g.description, g.sortOrder],
      );
    }
    console.log(`✅ Đã tạo sẵn ${DEFAULT_GENRES.length} thể loại gốc.`);
  }

  const { email, password } = parseArgs(process.argv.slice(2));
  if (email) {
    const finalPassword = password || randomPassword();
    const pwHash = hashPassword(finalPassword);
    const normalizedEmail = email.trim().toLowerCase();

    const { rows } = await client.query(
      `insert into public.admin_users (email, password_hash, display_name, role)
       values ($1, $2, 'Quản trị viên', 'admin')
       on conflict (email) do update set
         password_hash = excluded.password_hash,
         role = 'admin',
         updated_at = now()
       returning id, email`,
      [normalizedEmail, pwHash],
    );

    console.log(`✅ Đã cấu hình tài khoản Quản trị viên: ${rows[0].email}`);
    if (!password) {
      console.log(`🔑 Mật khẩu tự sinh: ${finalPassword} (hãy lưu lại ngay!)`);
    }
  } else {
    console.log(
      "ℹ️  Gợi ý: Để tạo tài khoản Admin, chạy:\n" +
        "    npm run db:setup -- admin@domain.com --password MatKhauCuaBan",
    );
  }
} catch (err) {
  console.error("❌ Lỗi khi khởi tạo DB:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
