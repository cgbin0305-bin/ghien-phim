"use server";

import { put } from "@vercel/blob";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { isDemoMode, siteConfig } from "@/lib/env";

/** Bucket dự phòng trên Supabase Storage nếu chưa gắn Vercel Blob. */
const BUCKET = "media";

/** Cho phép chọn ảnh gốc từ máy tới 8 MB, sau đó server tự resize + nén WebP siêu nhẹ (~30–160 KB). */
const MAX_BYTES = 8 * 1024 * 1024;

/** Chỉ chấp nhận ảnh raster. SVG bị loại vì có thể chứa script. */
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp", "image/avif"];

export type ImageUploadPreset = "poster" | "backdrop" | "cover" | "logo" | "qr";

export interface UploadImageResult {
  success?: string;
  error?: string;
  /** URL công khai của ảnh vừa tải lên. */
  url?: string;
  /** Thông tin dung lượng sau khi nén để hiển thị cho Admin. */
  sizeKb?: number;
}

interface PresetSpec {
  maxWidth: number;
  maxHeight: number;
  quality: number;
  alphaQuality: number;
}

/**
 * Cấu hình kích thước & độ nén thông minh theo đúng mục đích hiển thị trên giao diện:
 * - `poster`   (card phim 16:9): tối đa 960×540px, WebP q80 (~25–65 KB thay vì 2–5 MB!)
 * - `backdrop` (hero full-width): tối đa 1600×900px, WebP q80 (~60–150 KB)
 * - `cover`    (ảnh bìa bài viết): tối đa 1280×720px, WebP q80 (~40–95 KB)
 * - `logo`     (biểu trưng header): tối đa 512×512px, giữ kênh trong suốt alpha 90 (~8–25 KB)
 * - `qr`       (mã VietQR chuyển khoản): tối đa 640×640px, nét cao q88 để camera quét nhạy (~15–35 KB)
 */
const PRESET_SPECS: Record<ImageUploadPreset, PresetSpec> = {
  poster: { maxWidth: 960, maxHeight: 540, quality: 80, alphaQuality: 85 },
  backdrop: { maxWidth: 1600, maxHeight: 900, quality: 80, alphaQuality: 85 },
  cover: { maxWidth: 1280, maxHeight: 720, quality: 80, alphaQuality: 85 },
  logo: { maxWidth: 512, maxHeight: 512, quality: 86, alphaQuality: 92 },
  qr: { maxWidth: 640, maxHeight: 640, quality: 88, alphaQuality: 95 },
};

function resolvePreset(raw: FormDataEntryValue | null): ImageUploadPreset {
  const val = typeof raw === "string" ? raw.trim() : "";
  if (val === "poster" || val === "backdrop" || val === "cover" || val === "logo" || val === "qr") {
    return val;
  }
  return "backdrop";
}

function isVercelBlobEnabled(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN?.trim());
}

/**
 * Thu nhỏ ảnh đúng tỷ lệ hiển thị và nén WebP chất lượng cao bằng mozjpeg/libwebp của `sharp`:
 * - Xoá sạch EXIF/metadata thừa (tiết kiệm thêm 10–40 KB và bảo vệ quyền riêng tư).
 * - Dùng `smartSubsampling` + `effort: 5` để giữ viền chữ/trang phục cổ trang sắc nét ở dung lượng thấp nhất.
 */
async function compressImageByPreset(
  input: Buffer,
  type: string,
  name: string,
  preset: ImageUploadPreset,
): Promise<{ buffer: Buffer; contentType: string; extension: string }> {
  const originalExt = name.split(".").pop()?.toLowerCase() || "png";
  const fallback = { buffer: input, contentType: type, extension: originalExt };
  const spec = PRESET_SPECS[preset];

  try {
    const { default: sharp } = await import("sharp");
    const output = await sharp(input, { failOn: "none" })
      .rotate() // Tự xoay đúng chiều theo EXIF trước khi strip metadata
      .resize({
        width: spec.maxWidth,
        height: spec.maxHeight,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({
        quality: spec.quality,
        alphaQuality: spec.alphaQuality,
        smartSubsample: true,
        effort: 5,
      })
      .toBuffer();

    if (output.length >= input.length && type === "image/webp") {
      return fallback;
    }
    return { buffer: output, contentType: "image/webp", extension: "webp" };
  } catch {
    return fallback;
  }
}

/**
 * Tải ảnh lên Vercel Blob (ưu tiên mặc định) hoặc Supabase Storage dự phòng,
 * tự động resize & nén WebP tối ưu dung lượng trước khi lưu.
 */
export async function uploadImageAction(formData: FormData): Promise<UploadImageResult> {
  if (isDemoMode && !isVercelBlobEnabled()) {
    return {
      error:
        "Chưa cấu hình Vercel Blob (`BLOB_READ_WRITE_TOKEN`). Hãy kết nối Blob Store trên Vercel để tải ảnh lên.",
    };
  }

  if (!isDemoMode) {
    await requireAdmin();
  }

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { error: "Chưa chọn file ảnh." };
  }

  if (!ALLOWED_TYPES.includes(file.type)) {
    return {
      error: "Định dạng ảnh không được hỗ trợ. Chỉ nhận JPG, PNG, WebP hoặc AVIF.",
    };
  }

  if (file.size > MAX_BYTES) {
    return { error: "Ảnh vượt quá 8 MB. Vui lòng chọn ảnh nhỏ hơn 8 MB." };
  }

  const preset = resolvePreset(formData.get("preset"));

  const safeBase = file.name
    .replace(/\.[^.]+$/, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

  try {
    const original = Buffer.from(await file.arrayBuffer());
    const { buffer: fileBuffer, contentType, extension } = await compressImageByPreset(
      original,
      file.type,
      file.name,
      preset,
    );
    const sizeKb = Math.max(1, Math.round(fileBuffer.length / 1024));
    const fileName = `${preset}-${safeBase || "image"}-${Date.now()}.${extension}`;

    if (isVercelBlobEnabled()) {
      const blob = await put(`media/${fileName}`, fileBuffer, {
        access: "public",
        contentType,
        addRandomSuffix: false,
        // Tên file chứa timestamp duy nhất -> cache bất biến 1 năm trên CDN toàn cầu
        cacheControlMaxAge: 31536000,
      });
      revalidatePath("/admin/cai-dat");
      return {
        success: `Đã tối ưu & tải ảnh lên Vercel Blob (${sizeKb} KB).`,
        url: blob.url,
        sizeKb,
      };
    }

    if (!siteConfig.url || !siteConfig.anonKey) {
      return {
        error:
          "Chưa có BLOB_READ_WRITE_TOKEN trên dự án. Hãy vào Vercel -> Storage -> Create Blob Store để bật lưu trữ ảnh.",
      };
    }

    const [{ getAdminClient }, { createClient }] = await Promise.all([
      import("@/lib/supabase/admin-storage"),
      import("@/lib/supabase/server"),
    ]);
    const storageClient = siteConfig.serviceRoleKey
      ? getAdminClient()
      : await createClient();

    const { error } = await storageClient.storage
      .from(BUCKET)
      .upload(fileName, fileBuffer, {
        contentType,
        upsert: false,
        cacheControl: "31536000",
      });

    if (error) {
      return { error: `Không tải lên được: ${error.message}` };
    }

    const { data } = storageClient.storage.from(BUCKET).getPublicUrl(fileName);

    revalidatePath("/admin/cai-dat");
    return {
      success: `Đã tối ưu & tải ảnh lên (${sizeKb} KB).`,
      url: data.publicUrl,
      sizeKb,
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "Không tải ảnh lên được.",
    };
  }
}
