import { getStore } from "@/lib/data";
import { getDataMode } from "@/lib/env";
import { AnalyticsDashboard } from "@/components/admin/analytics-dashboard";
import type { LinkCheckResult } from "@/config/mockAnalyticsData";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Phân tích & Sức khỏe Link",
};

/**
 * Nạp toàn bộ link tập phim để quét sức khỏe link:
 * - Chế độ `postgres` (Vercel / Neon): Nạp toàn bộ bằng ĐÚNG 1 CÂU SQL JOIN phẳng!
 * - Chế độ `supabase` (legacy): 2 truy vấn phẳng song song.
 * - Chế độ `demo`: Đọc từ demo store trong RAM.
 */
async function loadRealLinksForHealthCheck(): Promise<LinkCheckResult[]> {
  const realLinks: LinkCheckResult[] = [];
  const mode = getDataMode();

  if (mode === "postgres") {
    try {
      const { queryRows } = await import("@/lib/db/neon");
      const rows = await queryRows<{
        movie_id: string;
        movie_slug: string;
        movie_title: string;
        ep_id: string;
        ep_num: number;
        ep_title: string;
        source_id: string;
        provider: string;
        source_url: string;
        label: string | null;
      }>(`
        select
          m.id as movie_id,
          m.slug as movie_slug,
          m.title as movie_title,
          e.id as ep_id,
          e.episode_number as ep_num,
          e.title as ep_title,
          vs.id as source_id,
          vs.provider,
          vs.source_url,
          vs.label
        from public.video_sources vs
        join public.episodes e on e.id = vs.episode_id
        join public.movies m on m.id = e.movie_id
        order by m.sort_order asc, e.episode_number asc, vs.priority asc
      `);

      for (const row of rows) {
        const urls = row.source_url
          .split(/[\r\n,]+/)
          .map((u) => u.trim())
          .filter(Boolean);

        urls.forEach((url, idx) => {
          const isFacebook =
            row.provider === "facebook" || /facebook\.com|fb\.watch/i.test(url);

          realLinks.push({
            id: `${row.ep_id}-${row.source_id}-${idx}`,
            movieId: row.movie_id,
            movieSlug: row.movie_slug,
            movieTitle: row.movie_title,
            episodeId: row.ep_id,
            episodeNumber: Number(row.ep_num),
            episodeTitle: row.ep_title,
            serverLabel:
              urls.length > 1
                ? `${row.label || "Server"} #${idx + 1}`
                : row.label || (isFacebook ? "Server FB" : "Server YT"),
            provider: isFacebook ? "facebook" : "youtube",
            sourceUrl: url,
            status: "idle",
            httpCode: null,
            statusMessage: "Chưa kiểm tra",
            checkedAt: null,
          });
        });
      }
      return realLinks;
    } catch {
      // Fallback sang getStore bên dưới nếu lỗi
    }
  }

  if (mode === "supabase") {
    const { createClient } = await import("@/lib/supabase/server");
    const client = await createClient();
    const [moviesRes, episodesRes] = await Promise.all([
      client.from("movies").select("id, slug, title").order("sort_order", { ascending: true }),
      client
        .from("episodes")
        .select(
          "id, movie_id, episode_number, title, video_sources(id, provider, source_url, label, priority)",
        )
        .order("episode_number", { ascending: true }),
    ]);

    if (!moviesRes.error && !episodesRes.error) {
      const movieMap = new Map(
        ((moviesRes.data ?? []) as Array<{ id: string; slug: string; title: string }>).map((m) => [
          m.id,
          m,
        ]),
      );

      type EpisodeRowWithSources = {
        id: string;
        movie_id: string;
        episode_number: number;
        title: string;
        video_sources: Array<{
          id: string;
          provider: string;
          source_url: string;
          label: string | null;
          priority: number;
        }> | null;
      };

      for (const ep of (episodesRes.data ?? []) as unknown as EpisodeRowWithSources[]) {
        const movie = movieMap.get(ep.movie_id);
        if (!movie) continue;

        const sources = [...(ep.video_sources ?? [])].sort((a, b) => a.priority - b.priority);
        for (const source of sources) {
          const urls = source.source_url
            .split(/[\r\n,]+/)
            .map((u) => u.trim())
            .filter(Boolean);

          urls.forEach((url, idx) => {
            const isFacebook =
              source.provider === "facebook" || /facebook\.com|fb\.watch/i.test(url);

            realLinks.push({
              id: `${ep.id}-${source.id}-${idx}`,
              movieId: movie.id,
              movieSlug: movie.slug,
              movieTitle: movie.title,
              episodeId: ep.id,
              episodeNumber: ep.episode_number,
              episodeTitle: ep.title,
              serverLabel:
                urls.length > 1
                  ? `${source.label || "Server"} #${idx + 1}`
                  : source.label || (isFacebook ? "Server FB" : "Server YT"),
              provider: isFacebook ? "facebook" : "youtube",
              sourceUrl: url,
              status: "idle",
              httpCode: null,
              statusMessage: "Chưa kiểm tra",
              checkedAt: null,
            });
          });
        }
      }

      return realLinks;
    }
  }

  const store = await getStore();
  const movies = await store.listAllMoviesForAdmin();
  const episodesByMovie = await Promise.all(
    movies.map(async (movie) => ({
      movie,
      episodes: await store.listEpisodes(movie.id),
    })),
  );

  for (const { movie, episodes } of episodesByMovie) {
    for (const ep of episodes) {
      for (const source of ep.sources) {
        const urls = source.sourceUrl
          .split(/[\r\n,]+/)
          .map((u) => u.trim())
          .filter(Boolean);

        urls.forEach((url, idx) => {
          const isFacebook =
            source.provider === "facebook" || /facebook\.com|fb\.watch/i.test(url);

          realLinks.push({
            id: `${ep.id}-${source.id}-${idx}`,
            movieId: movie.id,
            movieSlug: movie.slug,
            movieTitle: movie.title,
            episodeId: ep.id,
            episodeNumber: ep.episodeNumber,
            episodeTitle: ep.title,
            serverLabel:
              urls.length > 1
                ? `${source.label || "Server"} #${idx + 1}`
                : source.label || (isFacebook ? "Server FB" : "Server YT"),
            provider: isFacebook ? "facebook" : "youtube",
            sourceUrl: url,
            status: "idle",
            httpCode: null,
            statusMessage: "Chưa kiểm tra",
            checkedAt: null,
          });
        });
      }
    }
  }

  return realLinks;
}

export default async function AdminAnalyticsPage() {
  const realLinks = await loadRealLinksForHealthCheck();
  return <AnalyticsDashboard realLinks={realLinks} />;
}
