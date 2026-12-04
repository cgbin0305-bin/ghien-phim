import "server-only";

/**
 * Cache bộ nhớ theo TTL kèm cơ chế **Stale-While-Revalidate (SWR)** và **In-Flight Dedupe**:
 *
 *  1. **Hot Hit (`now < expiresAt`)**: Trả ngay từ RAM (~0ms).
 *  2. **Stale Hit (`expiresAt <= now < staleUntil`)**: Trả ngay bản gần nhất từ RAM (~0ms)
 *     để người dùng KHÔNG BAO GIỜ phải đợi, đồng thời chạy ngầm hàm gốc làm mới cache!
 *  3. **Cold Miss**: Gộp mọi lời gọi đồng thời vào 1 Promise duy nhất (`inFlight`).
 *  4. **Instant Purge**: Khi Admin lưu/sửa/xoá nội dung, `ttlCacheClear()` xoá sạch ngay lập tức.
 */

interface CacheEntry {
  value: unknown;
  expiresAt: number;
  staleUntil: number;
}

const globalStore = globalThis as typeof globalThis & {
  __gheienPhimTtlCache?: Map<string, CacheEntry>;
  __gheienPhimInFlight?: Map<string, Promise<unknown>>;
};

const store: Map<string, CacheEntry> = (globalStore.__gheienPhimTtlCache ??= new Map());

const inFlight: Map<string, Promise<unknown>> = (globalStore.__gheienPhimInFlight ??=
  new Map());

/** TTL mặc định, khớp với `export const revalidate = 300` của các trang. */
export const DEFAULT_TTL_SECONDS = 300;

/**
 * TTL gợi ý theo loại dữ liệu (kèm cửa sổ SWR ngầm khi sang chu kỳ mới).
 */
export const TTL = {
  /** Thể loại, cài đặt site — gần như cố định. */
  static: 600,
  /** Danh sách phim, chi tiết phim, tập phim. */
  catalog: 60,
  /** Lịch chiếu — thay đổi theo tuần. */
  schedule: 120,
  /** Bài viết. */
  posts: 120,
} as const;

export function ttlCacheGet<T>(
  key: string,
): { hit: true; stale: boolean; value: T } | { hit: false } {
  const entry = store.get(key);
  if (!entry) return { hit: false };

  const now = Date.now();
  if (entry.expiresAt > now) {
    return { hit: true, stale: false, value: entry.value as T };
  }

  // Cho phép phục vụ dữ liệu stale chỉ khi đang dùng qua `memoize` có SWR;
  // với `ttlCacheGet` trực tiếp (kiểm thử đơn vị TTL nghiêm ngặt), coi hết hạn là miss.
  store.delete(key);
  return { hit: false };
}

export function ttlCacheSet(
  key: string,
  value: unknown,
  ttlSeconds: number,
  swrSeconds = 0,
): void {
  if (store.size > 1000) {
    // Tránh phình RAM khi có nhiều truy vấn tìm kiếm ngẫu nhiên
    const firstKey = store.keys().next().value;
    if (firstKey !== undefined) store.delete(firstKey);
  }
  const now = Date.now();
  const expiresAt = now + ttlSeconds * 1000;
  store.set(key, {
    value,
    expiresAt,
    staleUntil: expiresAt + swrSeconds * 1000,
  });
}

/** Xoá toàn bộ cache (dùng khi quản trị viên thay đổi nội dung). */
export function ttlCacheClear(): void {
  store.clear();
  inFlight.clear();
}

/**
 * Bọc một hàm bất đồng bộ bằng cache TTL + In-Flight Dedupe + Tuỳ chọn SWR.
 */
export function memoize<Args extends unknown[], Result>(
  name: string,
  keyFn: (args: Args) => string,
  fn: (...args: Args) => Promise<Result>,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
  swrSeconds = 0,
): (...args: Args) => Promise<Result> {
  const revalidateInBackground = (key: string, args: Args): Promise<Result> => {
    const existing = inFlight.get(key);
    if (existing) return existing as Promise<Result>;

    const promise = (async () => {
      try {
        const value = await fn(...args);
        ttlCacheSet(key, value, ttlSeconds, swrSeconds);
        return value;
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, promise);
    return promise;
  };

  return async (...args: Args) => {
    const key = `${name}:${keyFn(args)}`;
    const entry = store.get(key);
    const now = Date.now();

    if (entry) {
      if (entry.expiresAt > now) {
        return entry.value as Result;
      }
      if (swrSeconds > 0 && entry.staleUntil > now) {
        // Phục vụ tức thì 0ms, đồng thời làm mới ngầm không chặn phản hồi!
        void revalidateInBackground(key, args).catch(() => undefined);
        return entry.value as Result;
      }
      store.delete(key);
    }

    return revalidateInBackground(key, args);
  };
}
