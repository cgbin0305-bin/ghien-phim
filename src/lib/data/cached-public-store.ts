import "server-only";
import { unstable_cache } from "next/cache";
import type { DataStore, MovieFilters } from "@/lib/data/types";
import { memoize, TTL } from "@/lib/data/ttl-cache";
import { CACHE_TAGS } from "@/lib/supabase/public";

/**
 * Bọc store công khai bằng **2 tầng Cache nối tiếp** cho tốc độ phản hồi tối đa:
 *
 *  - **Tầng L1 (In-Memory RAM + Stale-While-Revalidate)**:
 *    Trả dữ liệu trong `~0.01ms` ngay trên cùng instance Serverless đang nóng.
 *    Kể cả khi vừa hết TTL, cửa sổ SWR vẫn trả ngay kết quả sẵn có và cập nhật ngầm!
 *
 *  - **Tầng L2 (Vercel Data Cache — `unstable_cache`)**:
 *    Chia sẻ kết quả đã cache xuyên suốt mọi Serverless instance trên Vercel CDN/Edge.
 *    Nhờ vậy ngay cả khi một instance mới Cold Start, nó cũng đọc thẳng từ Vercel Data Cache
 *    mà không đánh thức DB Postgres! Khi Admin bấm lưu, `revalidateTag(...)` xoá sạch tức thì.
 */

const CACHEABLE: Array<{
  name: keyof DataStore;
  key: (args: unknown[]) => string;
  ttl: number;
  swr: number;
  tags: string[];
}> = [
  { name: "getSettings", key: () => "settings", ttl: TTL.static, swr: 600, tags: [CACHE_TAGS.settings] },
  { name: "getGenres", key: () => "genres", ttl: TTL.static, swr: 600, tags: [CACHE_TAGS.genres] },
  { name: "listMovieYears", key: () => "years", ttl: TTL.static, swr: 600, tags: [CACHE_TAGS.movies] },
  {
    name: "listMovies",
    key: (args) => {
      const f = (args[0] ?? {}) as MovieFilters;
      return JSON.stringify({
        q: f.query ?? null,
        genre: f.genre ?? null,
        year: f.year ?? null,
        releaseStatus: f.releaseStatus ?? null,
        sort: f.sort ?? null,
        page: f.page ?? 1,
        perPage: f.perPage ?? null,
      });
    },
    ttl: TTL.catalog,
    swr: 300,
    tags: [CACHE_TAGS.movies, CACHE_TAGS.episodes, CACHE_TAGS.genres],
  },
  {
    name: "getMovieBySlug",
    key: (args) => `slug:${args[0]}`,
    ttl: TTL.catalog,
    swr: 300,
    tags: [CACHE_TAGS.movies, CACHE_TAGS.episodes, CACHE_TAGS.genres],
  },
  {
    name: "getMovieById",
    key: (args) => `id:${args[0]}`,
    ttl: TTL.catalog,
    swr: 300,
    tags: [CACHE_TAGS.movies, CACHE_TAGS.episodes, CACHE_TAGS.genres],
  },
  {
    name: "getRelatedMovies",
    key: (args) => {
      const movie = args[0] as { id?: string };
      return `related:${movie?.id ?? ""}:${args[1] ?? 8}`;
    },
    ttl: TTL.catalog,
    swr: 300,
    tags: [CACHE_TAGS.movies, CACHE_TAGS.genres],
  },
  {
    name: "listEpisodes",
    key: (args) => `eps:${args[0]}`,
    ttl: TTL.catalog,
    swr: 300,
    tags: [CACHE_TAGS.episodes],
  },
  {
    name: "getEpisodeBySlug",
    key: (args) => `ep:${args[0]}:${args[1]}`,
    ttl: TTL.catalog,
    swr: 300,
    tags: [CACHE_TAGS.movies, CACHE_TAGS.episodes],
  },
  {
    name: "getLatestPublishedEpisode",
    key: (args) => `latest:${args[0]}`,
    ttl: TTL.catalog,
    swr: 300,
    tags: [CACHE_TAGS.episodes],
  },
  {
    name: "getScheduleForWeek",
    key: (args) => `week:${args[0]}`,
    ttl: TTL.schedule,
    swr: 300,
    tags: [CACHE_TAGS.schedule, CACHE_TAGS.movies, CACHE_TAGS.episodes],
  },
  {
    name: "listUpcomingSchedule",
    key: (args) => `upcoming:${args[0] ?? 10}`,
    ttl: TTL.schedule,
    swr: 300,
    tags: [CACHE_TAGS.schedule, CACHE_TAGS.movies],
  },
  {
    name: "listPosts",
    key: (args) => {
      const o = (args[0] ?? {}) as { type?: string; limit?: number };
      return `posts:${o.type ?? "all"}:${o.limit ?? "all"}`;
    },
    ttl: TTL.posts,
    swr: 300,
    tags: [CACHE_TAGS.posts],
  },
  {
    name: "getPostBySlug",
    key: (args) => `post:${args[0]}`,
    ttl: TTL.posts,
    swr: 300,
    tags: [CACHE_TAGS.posts],
  },
];

function wrapWithNextDataCache(
  name: string,
  fn: (...args: unknown[]) => Promise<unknown>,
  ttl: number,
  tags: string[],
  enabled: boolean,
): (...args: unknown[]) => Promise<unknown> {
  if (!enabled) return fn;

  // Ngoài môi trường Next runtime (ví dụ Vitest), `unstable_cache` ném lỗi incrementalCache missing -> tự động fallback mượt mà
  const dcWrapped = unstable_cache(fn, [`gp-public-store:${name}`], {
    revalidate: ttl,
    tags,
  });

  return async (...args: unknown[]) => {
    try {
      return await dcWrapped(...args);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (/incrementalCache|invariant|static generation store/i.test(msg)) {
        return fn(...args);
      }
      throw err;
    }
  };
}

export function createCachedPublicStore(store: DataStore): DataStore {
  const proxy = { ...store } as DataStore;
  // Bật tầng L2 Vercel Data Cache khi chạy với DB thật (postgres/supabase);
  // với unit test truyền mock store (`mode: "demo"`), chỉ dùng L1 để kiểm thử chính xác TTL giả lập.
  const useNextDataCache = store.mode === "postgres";

  for (const entry of CACHEABLE) {
    const original = store[entry.name] as unknown as (...args: unknown[]) => Promise<unknown>;
    if (typeof original !== "function") continue;

    const bound = original.bind(store) as (...args: unknown[]) => Promise<unknown>;
    const l2Fn = wrapWithNextDataCache(
      String(entry.name),
      bound,
      entry.ttl,
      entry.tags,
      useNextDataCache,
    );

    const cached = memoize(
      String(entry.name),
      entry.key,
      l2Fn,
      entry.ttl,
      useNextDataCache ? entry.swr : 0,
    ) as unknown as DataStore[typeof entry.name];

    (proxy as unknown as Record<string, unknown>)[entry.name] = cached;
  }

  return proxy;
}
