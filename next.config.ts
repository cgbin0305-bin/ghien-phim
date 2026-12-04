import type { NextConfig } from "next";
import { IMAGE_REMOTE_PATTERNS } from "./src/lib/image-hosts";

const isDev = process.env.NODE_ENV === "development";

/**
 * Content Security Policy.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://*.public.blob.vercel-storage.com https://*.supabase.co wss://*.supabase.co",
  "frame-src 'self' https://www.youtube-nocookie.com https://www.youtube.com https://m.youtube.com https://www.facebook.com https://facebook.com https://m.facebook.com https://web.facebook.com https://*.facebook.com",
  "media-src 'self' https://*.public.blob.vercel-storage.com https://*.supabase.co",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
  "upgrade-insecure-requests",
].join("; ");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  compress: true,
  experimental: {
    serverActions: {
      // Cho phép chọn ảnh gốc tới 8 MB (sau đó server tự nén xuống WebP vài chục KB).
      bodySizeLimit: "8mb",
    },
    optimizePackageImports: ["lucide-react"],
  },
  images: {
    remotePatterns: IMAGE_REMOTE_PATTERNS,
    formats: ["image/avif", "image/webp"],
    // Thu gọn thang kích thước chuẩn (6 mức thay vì 8 mức 3840px mặc định của Next.js)
    // để không bao giờ sinh ảnh 4K lãng phí băng thông và tăng tỷ lệ trúng cache CDN lên tối đa!
    deviceSizes: [640, 828, 1080, 1280, 1600],
    imageSizes: [80, 96, 128, 256, 384],
    // Giữ ảnh đã tối ưu trong cache CDN 31 ngày.
    minimumCacheTTL: 2678400,
    dangerouslyAllowSVG: true,
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
    localPatterns: [{ pathname: "/api/poster/**" }],
  },
  async headers() {
    return [
      {
        source: "/_next/image",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, stale-while-revalidate=86400, immutable",
          },
        ],
      },
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-DNS-Prefetch-Control", value: "on" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), browsing-topics=()",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          { key: "Content-Security-Policy", value: csp },
        ],
      },
    ];
  },
};

export default nextConfig;
