"use server";

import { revalidatePath } from "next/cache";
import { getDataMode, isDemoMode } from "@/lib/env";
import { isUuid } from "@/lib/data/uuid";
import { ttlCacheGet, ttlCacheSet } from "@/lib/data/ttl-cache";

export type ReactionKey = "tuyet_pham" | "dao_huu" | "hong_tap" | "cam_dong";

export type ReactionCounts = {
  tuyet_pham: number;
  dao_huu: number;
  hong_tap: number;
  cam_dong: number;
};

export interface MovieCommunityStats {
  movieId: string;
  views: number;
  reactions: ReactionCounts;
}

export interface BrokenEpisodeReport {
  id: string;
  movieId: string;
  episodeId: string;
  movieSlug: string;
  movieTitle: string;
  episodeSlug: string;
  episodeTitle: string;
  serverLabel: string | null;
  note: string | null;
  status: "pending" | "resolved";
  createdAt: string;
}

interface CommunityFallbackStore {
  statsByMovieId: Map<string, MovieCommunityStats>;
  brokenReports: BrokenEpisodeReport[];
}

const globalForCommunity = globalThis as unknown as {
  __gheienphimCommunityStore?: CommunityFallbackStore;
};

function getFallbackStore(): CommunityFallbackStore {
  if (!globalForCommunity.__gheienphimCommunityStore) {
    globalForCommunity.__gheienphimCommunityStore = {
      statsByMovieId: new Map<string, MovieCommunityStats>(),
      brokenReports: [],
    };
  }
  return globalForCommunity.__gheienphimCommunityStore;
}

const DEFAULT_REACTIONS: ReactionCounts = {
  tuyet_pham: 0,
  dao_huu: 0,
  hong_tap: 0,
  cam_dong: 0,
};

function normalizeReactions(raw: unknown): ReactionCounts {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_REACTIONS };
  const obj = raw as Record<string, unknown>;
  return {
    tuyet_pham: Math.max(0, Number(obj.tuyet_pham) || 0),
    dao_huu: Math.max(0, Number(obj.dao_huu) || 0),
    hong_tap: Math.max(0, Number(obj.hong_tap) || 0),
    cam_dong: Math.max(0, Number(obj.cam_dong) || 0),
  };
}

/**
 * Đọc số lượt xem và cảm xúc của danh sách phim với cache TTL + Graceful Fallback.
 */
export async function getMoviesCommunityStats(
  movieIds: string[],
): Promise<Record<string, MovieCommunityStats>> {
  const fallback = getFallbackStore();
  const result: Record<string, MovieCommunityStats> = {};

  if (movieIds.length === 0) {
    return result;
  }

  const missingIds: string[] = [];

  for (const id of movieIds) {
    const mem = fallback.statsByMovieId.get(id);
    const cached = ttlCacheGet<MovieCommunityStats>(`comm-stat:${id}`);

    if (cached.hit && cached.value) {
      result[id] = {
        movieId: id,
        views: Math.max(cached.value.views, mem?.views ?? 0),
        reactions: {
          tuyet_pham: Math.max(cached.value.reactions.tuyet_pham, mem?.reactions.tuyet_pham ?? 0),
          dao_huu: Math.max(cached.value.reactions.dao_huu, mem?.reactions.dao_huu ?? 0),
          hong_tap: Math.max(cached.value.reactions.hong_tap, mem?.reactions.hong_tap ?? 0),
          cam_dong: Math.max(cached.value.reactions.cam_dong, mem?.reactions.cam_dong ?? 0),
        },
      };
    } else {
      result[id] = mem
        ? {
            movieId: id,
            views: mem.views,
            reactions: { ...mem.reactions },
          }
        : {
            movieId: id,
            views: 0,
            reactions: { ...DEFAULT_REACTIONS },
          };

      if (!isDemoMode && isUuid(id)) {
        missingIds.push(id);
      }
    }
  }

  if (isDemoMode || missingIds.length === 0) {
    return result;
  }

  const mode = getDataMode();

  try {
    let rows: Array<{ id: string; views?: number | string | null; reactions?: unknown }> = [];

    if (mode === "postgres") {
      const { queryRows } = await import("@/lib/db/neon");
      rows = await queryRows<{ id: string; views: number | string | null; reactions: unknown }>(
        `select id, views, reactions from public.movies where id = any($1::uuid[])`,
        [missingIds],
      );
    } else {
      const { createPublicClient } = await import("@/lib/supabase/public");
      const client = createPublicClient();
      const { data, error } = await client
        .from("movies")
        .select("id, views, reactions")
        .in("id", missingIds);
      if (error) throw error;
      rows = (data ?? []) as unknown as typeof rows;
    }

    const foundIds = new Set<string>();
    for (const row of rows) {
      foundIds.add(row.id);
      const mem = fallback.statsByMovieId.get(row.id);
      const dbViews = Math.max(0, Number(row.views) || 0);
      const dbReactions = normalizeReactions(row.reactions);

      const stats: MovieCommunityStats = {
        movieId: row.id,
        views: Math.max(dbViews, mem?.views ?? 0),
        reactions: {
          tuyet_pham: Math.max(dbReactions.tuyet_pham, mem?.reactions.tuyet_pham ?? 0),
          dao_huu: Math.max(dbReactions.dao_huu, mem?.reactions.dao_huu ?? 0),
          hong_tap: Math.max(dbReactions.hong_tap, mem?.reactions.hong_tap ?? 0),
          cam_dong: Math.max(dbReactions.cam_dong, mem?.reactions.cam_dong ?? 0),
        },
      };
      result[row.id] = stats;
      ttlCacheSet(`comm-stat:${row.id}`, stats, 120);
    }

    for (const id of missingIds) {
      if (!foundIds.has(id)) {
        ttlCacheSet(`comm-stat:${id}`, result[id]!, 120);
      }
    }
  } catch {
    for (const id of missingIds) {
      ttlCacheSet(`comm-stat:${id}`, result[id]!, 300);
    }
  }

  return result;
}

/**
 * Tăng +1 lượt xem nguyên tử cho bộ phim (1 câu UPDATE ... RETURNING duy nhất trên Postgres).
 */
export async function incrementMovieViewAction(movieId: string): Promise<{ views: number }> {
  const fallback = getFallbackStore();
  const current = fallback.statsByMovieId.get(movieId) ?? {
    movieId,
    views: 0,
    reactions: { ...DEFAULT_REACTIONS },
  };
  current.views += 1;
  fallback.statsByMovieId.set(movieId, current);
  ttlCacheSet(`comm-stat:${movieId}`, current, 120);

  if (isDemoMode || !isUuid(movieId)) {
    return { views: current.views };
  }

  const mode = getDataMode();

  try {
    if (mode === "postgres") {
      const { getSql } = await import("@/lib/db/neon");
      const sql = getSql();
      const rows = await sql`
        update public.movies
        set views = coalesce(views, 0) + 1
        where id = ${movieId}::uuid
        returning views
      `;
      const dbViews = Number((rows[0] as { views?: number | string } | undefined)?.views ?? 0);
      if (dbViews > 0) {
        current.views = Math.max(current.views, dbViews);
        fallback.statsByMovieId.set(movieId, current);
        ttlCacheSet(`comm-stat:${movieId}`, current, 120);
      }
      return { views: current.views };
    }

    const { createClient } = await import("@/lib/supabase/server");
    const client = await createClient();
    const { data: rpcViews, error: rpcError } = await client.rpc("increment_movie_view", {
      target_movie_id: movieId,
    });

    if (!rpcError && typeof rpcViews === "number") {
      current.views = Math.max(current.views, rpcViews);
      fallback.statsByMovieId.set(movieId, current);
      ttlCacheSet(`comm-stat:${movieId}`, current, 120);
      return { views: current.views };
    }
  } catch {
    // Graceful fallback
  }

  return { views: current.views };
}

/**
 * Tăng +1 cảm xúc cổ phong nguyên tử bằng `jsonb_set` trong 1 câu SQL duy nhất.
 */
export async function incrementMovieReactionAction(
  movieId: string,
  reactionKey: ReactionKey,
): Promise<{ reactions: ReactionCounts }> {
  const validKeys: ReactionKey[] = ["tuyet_pham", "dao_huu", "hong_tap", "cam_dong"];
  if (!validKeys.includes(reactionKey)) {
    return { reactions: { ...DEFAULT_REACTIONS } };
  }

  const fallback = getFallbackStore();
  const current = fallback.statsByMovieId.get(movieId) ?? {
    movieId,
    views: 0,
    reactions: { ...DEFAULT_REACTIONS },
  };
  current.reactions[reactionKey] = (current.reactions[reactionKey] ?? 0) + 1;
  fallback.statsByMovieId.set(movieId, current);
  ttlCacheSet(`comm-stat:${movieId}`, current, 120);

  if (isDemoMode || !isUuid(movieId)) {
    return { reactions: current.reactions };
  }

  const mode = getDataMode();

  try {
    if (mode === "postgres") {
      const { getSql } = await import("@/lib/db/neon");
      const sql = getSql();
      const rows = await sql`
        update public.movies
        set reactions = jsonb_set(
          coalesce(reactions, '{"tuyet_pham":0,"dao_huu":0,"hong_tap":0,"cam_dong":0}'::jsonb),
          array[${reactionKey}::text],
          to_jsonb(coalesce((reactions ->> ${reactionKey})::bigint, 0) + 1),
          true
        )
        where id = ${movieId}::uuid
        returning reactions
      `;
      const raw = (rows[0] as { reactions?: unknown } | undefined)?.reactions;
      if (raw) {
        const normalized = normalizeReactions(raw);
        current.reactions = {
          tuyet_pham: Math.max(current.reactions.tuyet_pham, normalized.tuyet_pham),
          dao_huu: Math.max(current.reactions.dao_huu, normalized.dao_huu),
          hong_tap: Math.max(current.reactions.hong_tap, normalized.hong_tap),
          cam_dong: Math.max(current.reactions.cam_dong, normalized.cam_dong),
        };
        fallback.statsByMovieId.set(movieId, current);
        ttlCacheSet(`comm-stat:${movieId}`, current, 120);
      }
      return { reactions: current.reactions };
    }

    const { createClient } = await import("@/lib/supabase/server");
    const client = await createClient();
    const { data: rpcReactions, error: rpcError } = await client.rpc("increment_movie_reaction", {
      target_movie_id: movieId,
      reaction_key: reactionKey,
    });

    if (!rpcError && rpcReactions) {
      const normalized = normalizeReactions(rpcReactions);
      current.reactions = {
        tuyet_pham: Math.max(current.reactions.tuyet_pham, normalized.tuyet_pham),
        dao_huu: Math.max(current.reactions.dao_huu, normalized.dao_huu),
        hong_tap: Math.max(current.reactions.hong_tap, normalized.hong_tap),
        cam_dong: Math.max(current.reactions.cam_dong, normalized.cam_dong),
      };
      fallback.statsByMovieId.set(movieId, current);
      ttlCacheSet(`comm-stat:${movieId}`, current, 120);
    }
  } catch {
    // Graceful fallback
  }

  return { reactions: current.reactions };
}

/**
 * Gửi báo cáo lỗi tập phim / link hỏng từ người xem.
 */
export async function reportBrokenEpisodeAction(input: {
  movieId: string;
  episodeId: string;
  movieSlug: string;
  movieTitle: string;
  episodeSlug: string;
  episodeTitle: string;
  serverLabel?: string;
  note?: string;
}): Promise<{ ok: boolean; message: string }> {
  const fallback = getFallbackStore();

  const report: BrokenEpisodeReport = {
    id: `rep-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    movieId: input.movieId,
    episodeId: input.episodeId,
    movieSlug: input.movieSlug,
    movieTitle: input.movieTitle,
    episodeSlug: input.episodeSlug,
    episodeTitle: input.episodeTitle,
    serverLabel: input.serverLabel?.trim() || null,
    note: input.note?.trim() || null,
    status: "pending",
    createdAt: new Date().toISOString(),
  };

  const existsInMem = fallback.brokenReports.some(
    (r) =>
      r.episodeId === report.episodeId &&
      r.status === "pending" &&
      r.serverLabel === report.serverLabel,
  );
  if (!existsInMem) {
    fallback.brokenReports.unshift(report);
    if (fallback.brokenReports.length > 50) {
      fallback.brokenReports.length = 50;
    }
  }

  if (!isDemoMode && isUuid(input.movieId) && isUuid(input.episodeId)) {
    const mode = getDataMode();
    try {
      if (mode === "postgres") {
        const { getSql } = await import("@/lib/db/neon");
        const sql = getSql();
        await sql`
          insert into public.broken_reports (
            movie_id, episode_id, movie_slug, movie_title,
            episode_slug, episode_title, server_label, note, status
          )
          values (
            ${input.movieId}::uuid,
            ${input.episodeId}::uuid,
            ${input.movieSlug},
            ${input.movieTitle},
            ${input.episodeSlug},
            ${input.episodeTitle},
            ${report.serverLabel},
            ${report.note},
            'pending'
          )
        `;
      } else {
        const { createClient } = await import("@/lib/supabase/server");
        const client = await createClient();
        await client.from("broken_reports").insert({
          movie_id: input.movieId,
          episode_id: input.episodeId,
          movie_slug: input.movieSlug,
          movie_title: input.movieTitle,
          episode_slug: input.episodeSlug,
          episode_title: input.episodeTitle,
          server_label: report.serverLabel,
          note: report.note,
          status: "pending",
        });
      }
    } catch {
      // Graceful fallback
    }
  }

  revalidatePath("/admin");
  return {
    ok: true,
    message: "Đã gửi báo lỗi tập phim tới Quản trị viên.",
  };
}

/**
 * Lấy danh sách các tập phim bị người dùng báo lỗi để hiển thị trên Admin Dashboard.
 */
export async function listBrokenReportsForAdmin(): Promise<BrokenEpisodeReport[]> {
  const fallback = getFallbackStore();
  const combined = new Map<string, BrokenEpisodeReport>();

  for (const item of fallback.brokenReports) {
    if (item.status === "pending") {
      combined.set(`${item.episodeId}-${item.serverLabel ?? ""}`, item);
    }
  }

  if (!isDemoMode) {
    const mode = getDataMode();
    try {
      let rows: Array<{
        id: string;
        movie_id: string;
        episode_id: string;
        movie_slug: string;
        movie_title: string;
        episode_slug: string;
        episode_title: string;
        server_label: string | null;
        note: string | null;
        status: "pending" | "resolved";
        created_at: Date | string;
      }> = [];

      if (mode === "postgres") {
        const { queryRows } = await import("@/lib/db/neon");
        rows = await queryRows(
          `select id, movie_id, episode_id, movie_slug, movie_title, episode_slug,
                  episode_title, server_label, note, status, created_at
           from public.broken_reports
           where status = 'pending'
           order by created_at desc
           limit 30`,
        );
      } else {
        const { createClient } = await import("@/lib/supabase/server");
        const client = await createClient();
        const { data, error } = await client
          .from("broken_reports")
          .select(
            "id, movie_id, episode_id, movie_slug, movie_title, episode_slug, episode_title, server_label, note, status, created_at",
          )
          .eq("status", "pending")
          .order("created_at", { ascending: false })
          .limit(30);
        if (!error && Array.isArray(data)) {
          rows = data as unknown as typeof rows;
        }
      }

      for (const row of rows) {
        const createdAt =
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
        combined.set(`${row.episode_id}-${row.server_label ?? ""}`, {
          id: row.id,
          movieId: row.movie_id,
          episodeId: row.episode_id,
          movieSlug: row.movie_slug,
          movieTitle: row.movie_title,
          episodeSlug: row.episode_slug,
          episodeTitle: row.episode_title,
          serverLabel: row.server_label,
          note: row.note,
          status: row.status,
          createdAt,
        });
      }
    } catch {
      // Graceful fallback
    }
  }

  return Array.from(combined.values()).sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
}

/**
 * Đánh dấu đã xử lý một báo cáo lỗi tập phim trên Admin Dashboard.
 */
export async function resolveBrokenReportAction(formData: FormData): Promise<void> {
  const id = String(formData.get("id") ?? "");
  const episodeId = String(formData.get("episodeId") ?? "");

  const fallback = getFallbackStore();
  for (const item of fallback.brokenReports) {
    if (item.id === id || (episodeId && item.episodeId === episodeId)) {
      item.status = "resolved";
    }
  }

  if (!isDemoMode) {
    const mode = getDataMode();
    try {
      if (mode === "postgres") {
        const { getSql } = await import("@/lib/db/neon");
        const sql = getSql();
        if (isUuid(id)) {
          await sql`update public.broken_reports set status = 'resolved' where id = ${id}::uuid`;
        } else if (isUuid(episodeId)) {
          await sql`update public.broken_reports set status = 'resolved' where episode_id = ${episodeId}::uuid`;
        }
      } else {
        const { createClient } = await import("@/lib/supabase/server");
        const client = await createClient();
        if (isUuid(id)) {
          await client.from("broken_reports").update({ status: "resolved" }).eq("id", id);
        } else if (isUuid(episodeId)) {
          await client
            .from("broken_reports")
            .update({ status: "resolved" })
            .eq("episode_id", episodeId);
        }
      }
    } catch {
      // Ignore DB error if table does not exist yet.
    }
  }

  revalidatePath("/admin");
}

export interface ModalEpisodeItem {
  id: string;
  slug: string;
  title: string;
  episodeNumber: number;
}

/**
 * Lấy nhanh danh sách các tập đã xuất bản của một bộ phim cho Modal Cuộn Tranh.
 */
export async function getPublishedEpisodesByMovieIdAction(
  movieId: string,
): Promise<ModalEpisodeItem[]> {
  try {
    const { getPublicStore } = await import("@/lib/data");
    const store = await getPublicStore();
    const episodes = await store.listEpisodes(movieId);
    return episodes
      .filter((ep) => ep.status === "published")
      .map((ep) => ({
        id: ep.id,
        slug: ep.slug,
        title: ep.title,
        episodeNumber: ep.episodeNumber,
      }));
  } catch {
    return [];
  }
}
