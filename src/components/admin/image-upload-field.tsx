"use client";

import * as React from "react";
import { ImageUp, Loader2, X } from "lucide-react";
import type { UseFormRegisterReturn } from "react-hook-form";
import {
  uploadImageAction,
  type ImageUploadPreset,
} from "@/app/admin/(panel)/media/actions";
import { Button } from "@/components/ui/button";
import { SafeImage } from "@/components/ui/safe-image";
import { cn } from "@/lib/utils";

type Registration = Pick<UseFormRegisterReturn, "name" | "onChange" | "onBlur" | "ref">;

interface ImageUploadFieldProps {
  /** Nhãn hiển thị, ví dụ "URL poster (ảnh ngang)". */
  label: string;
  /** Gợi ý về tỷ lệ/kích thước ảnh. */
  hint?: string;
  /** `id` của ô nhập (dùng cho `<label htmlFor>`). */
  id: string;
  /** Props từ `register()` của React Hook Form. */
  registration?: Registration;
  /** URL hiện tại. */
  value: string;
  /** Được gọi khi upload thành công với URL mới. */
  onUploaded: (url: string) => void;
  /** Lỗi validate từ form cha. */
  error?: string;
  /** Tỉ lệ khung xem trước (width/height). */
  aspect?: "16/9" | "square";
  /** Chế độ resize & nén tối ưu trên server (`poster` | `backdrop` | `cover` | `logo` | `qr`). */
  preset?: ImageUploadPreset;
  /** `false` khi form cha đã có sẵn ô nhập cho field này. */
  showInput?: boolean;
  className?: string;
}

const ASPECT_CLASS: Record<NonNullable<ImageUploadFieldProps["aspect"]>, string> = {
  "16/9": "aspect-video",
  square: "aspect-square",
};

/**
 * Resize sơ bộ trên trình duyệt bằng Canvas nếu người dùng chọn ảnh quá lớn (> 2.5 MB),
 * giúp tốc độ gửi lên Server nhanh gấp 5–10 lần trên mạng yếu và không bao giờ chạm trần
 * payload của Vercel Serverless Function, sau đó Server vẫn dùng `sharp` nén chuẩn WebP!
 */
async function preCompressOnClientIfHuge(file: File, maxDim = 2200): Promise<File> {
  if (typeof window === "undefined" || file.size < 2.2 * 1024 * 1024) {
    return file;
  }
  try {
    const bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    const scale = Math.min(1, maxDim / Math.max(width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return file;
    }
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    bitmap.close();

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/webp", 0.88),
    );
    if (!blob || blob.size >= file.size) return file;

    const baseName = file.name.replace(/\.[^.]+$/, "");
    return new File([blob], `${baseName}.webp`, { type: "image/webp" });
  } catch {
    return file;
  }
}

export function ImageUploadField({
  label,
  hint,
  id,
  registration,
  value,
  onUploaded,
  error,
  aspect = "16/9",
  preset,
  showInput = true,
  className,
}: ImageUploadFieldProps) {
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = React.useState(false);
  const [uploadError, setUploadError] = React.useState<string | null>(null);
  const [sizeBadge, setSizeBadge] = React.useState<number | null>(null);

  const resolvedPreset: ImageUploadPreset =
    preset ?? (aspect === "square" ? "logo" : "backdrop");

  async function handleFile(rawFile: File) {
    setUploadError(null);
    setSizeBadge(null);
    setUploading(true);

    try {
      const preparedFile = await preCompressOnClientIfHuge(rawFile);
      const formData = new FormData();
      formData.set("file", preparedFile);
      formData.set("preset", resolvedPreset);

      const result = await uploadImageAction(formData);
      if (result.error) {
        setUploadError(result.error);
      } else if (result.url) {
        onUploaded(result.url);
        if (result.sizeKb) setSizeBadge(result.sizeKb);
      }
    } catch {
      setUploadError("Không tải ảnh lên được. Vui lòng thử lại.");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  return (
    <div className={cn("space-y-2", className)}>
      <div className="flex items-end gap-3">
        <div
          className={cn(
            "relative w-32 shrink-0 overflow-hidden rounded-md border border-ink-700 bg-ink-850",
            ASPECT_CLASS[aspect],
          )}
        >
          {value ? (
            <SafeImage src={value} alt="" fill sizes="128px" className="object-cover" />
          ) : (
            <div className="grid h-full place-items-center text-xs text-mist-500">
              Chưa có ảnh
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1 space-y-1.5">
          {showInput && (
            <label htmlFor={id} className="block text-sm text-parchment-200">
              {label}
            </label>
          )}

          <div className="flex gap-2">
            {showInput && (
              <input
                id={id}
                type="text"
                name={registration?.name}
                value={value}
                onChange={(event) => {
                  if (registration) registration.onChange(event);
                  else onUploaded(event.target.value);
                }}
                onBlur={registration?.onBlur}
                ref={registration?.ref}
                placeholder="https://…"
                className="h-10 min-w-0 flex-1 rounded-md border border-ink-600 bg-ink-850 px-3 py-2 text-sm text-parchment-100 placeholder:text-mist-500 focus-visible:border-gold-500/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold-500/50"
              />
            )}

            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/avif"
              className="sr-only"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void handleFile(file);
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              className="shrink-0"
            >
              {uploading ? (
                <Loader2 className="animate-spin" aria-hidden="true" />
              ) : (
                <ImageUp aria-hidden="true" />
              )}
              {uploading ? "Đang nén & tải…" : "Tải lên"}
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {value && (
              <button
                type="button"
                onClick={() => {
                  setSizeBadge(null);
                  onUploaded("");
                }}
                className="inline-flex items-center gap-1 text-xs text-parchment-300/80 transition-colors hover:text-rouge-300"
              >
                <X className="size-3" aria-hidden="true" />
                Xoá ảnh
              </button>
            )}
            {sizeBadge !== null && (
              <span className="text-xs text-jade-300">
                Đã nén WebP chuẩn: {sizeBadge} KB
              </span>
            )}
          </div>
        </div>
      </div>

      {uploadError && (
        <p role="alert" className="text-xs text-rouge-300">
          {uploadError}
        </p>
      )}
      {error ? (
        <p className="text-xs text-rouge-300">{error}</p>
      ) : hint ? (
        <p className="text-xs leading-relaxed text-parchment-300/80">{hint}</p>
      ) : null}
    </div>
  );
}
