import "server-only";
import type {
  Episode,
  Genre,
  Movie,
  MovieWithStats,
  Post,
  ScheduleEvent,
  SiteSettings,
  VideoSource,
} from "@/lib/types";
import type {
  DataStore,
  DashboardStats,
  EpisodeInput,
  GenreInput,
  MovieFilters,
  MovieInput,
  MovieListResult,
  PostInput,
  ScheduleEventInput,
  ScheduleWeek,
} from "@/lib/data/types";
import { getSql, queryRows } from "@/lib/db/neon";
import { sortEpisodes } from "@/lib/episode-sort";
import {
  DONATE_CONFIG,
  parseContactNoteAndDonate,
  serializeContactNoteWithDonate,
} from "@/config/donateConfig";
import { addDays, getWeekUtcRange } from "@/lib/date";
import { isUuid } from "@/lib/data/uuid";

/**
 * Chuyển giá trị ngày/giờ từ Postgres sang chuỗi ISO ổn định.
 */
function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return new Date().toISOString();
}

function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return toIso(value);
}

function toDateOnlyOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "string") return value.slice(0, 10);
  return null;
}

interface SqlMovieAggRow {
  id: string;
  slug: string;
  title: string;
  original_title: string | null;
  synopsis: string | null;
  year: number | null;
  country: string | null;
  director: string | null;
  cast: string[] | null;
  poster_url: string | null;
  backdrop_url: string | null;
  trailer_url: string | null;
  status: "draft" | "published";
  release_status: "upcoming" | "airing" | "completed";
  total_episodes: number | null;
  subtitle_label: "vietsub" | "thuyet_minh" | "raw" | null;
  is_featured: boolean;
  sort_order: number;
  published_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  genres_json?: Array<{
    id: string;
    name: string;
    slug: string;
    description: string | null;
    sortOrder: number;
  }> | null;
  episode_count?: number | string | null;
  published_episode_count?: number | string | null;
  total_count?: number | string | null;
}

interface SqlEpisodeAggRow {
  id: string;
  movie_id: string;
  episode_number: number;
  title: string;
  slug: string;
  release_date: Date | string | null;
  status: "draft" | "published";
  description: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  sources_json?: Array<{
    id: string;
    episodeId: string;
    provider: "youtube" | "facebook";
    sourceUrl: string;
    label: string;
    priority: number;
    createdAt: string;
  }> | null;
}

interface SqlScheduleAggRow {
  id: string;
  movie_id: string;
  episode_id: string | null;
  episode_number: number | null;
  scheduled_at: Date | string;
  status: "scheduled" | "aired" | "postponed";
  note: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  movie_slug?: string | null;
  movie_title?: string | null;
  movie_poster_url?: string | null;
  ep_slug?: string | null;
  ep_title?: string | null;
  ep_number?: number | null;
  ep_status?: "draft" | "published" | null;
}

interface SqlPostAggRow {
  id: string;
  slug: string;
  title: string;
  excerpt: string | null;
  content?: string | null;
  cover_image_url: string | null;
  type: "weekly_schedule" | "movie_intro" | "announcement";
  status: "draft" | "published";
  week_start: Date | string | null;
  published_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  movies_json?: Array<{
    id: string;
    slug: string;
    title: string;
    posterUrl: string | null;
  }> | null;
}

/**
 * Biểu thức SQL gộp toàn bộ thể loại + số lượng tập của phim trong CÙNG 1 câu SELECT
 * bằng LATERAL subquery siêu nhẹ (đánh thẳng vào composite index `movie_genres_pkey`
 * và `episodes_movie_status_num_idx`), loại bỏ hoàn toàn 2–3 vòng mạng phụ trợ.
 */
const MOVIE_WITH_STATS_SELECT = `
  m.id, m.slug, m.title, m.original_title, m.synopsis, m.year, m.country,
  m.director, m."cast", m.poster_url, m.backdrop_url, m.trailer_url,
  m.status, m.release_status, m.total_episodes, m.subtitle_label,
  m.is_featured, m.sort_order, m.published_at, m.created_at, m.updated_at,
  coalesce(g_lat.genres_json, '[]'::json) as genres_json,
  coalesce(ep_lat.episode_count, 0)::int as episode_count,
  coalesce(ep_lat.published_episode_count, 0)::int as published_episode_count
`;

const MOVIE_WITH_STATS_JOINS = `
  left join lateral (
    select json_agg(
      json_build_object(
        'id', g.id,
        'name', g.name,
        'slug', g.slug,
        'description', g.description,
        'sortOrder', g.sort_order
      ) order by g.sort_order asc
    ) as genres_json
    from public.movie_genres mg
    join public.genres g on g.id = mg.genre_id
    where mg.movie_id = m.id
  ) g_lat on true
  left join lateral (
    select
      count(*)::int as episode_count,
      count(*) filter (where e.status = 'published')::int as published_episode_count
    from public.episodes e
    where e.movie_id = m.id
  ) ep_lat on true
`;

const EPISODE_WITH_SOURCES_SELECT = `
  e.id, e.movie_id, e.episode_number, e.title, e.slug, e.release_date,
  e.status, e.description, e.created_at, e.updated_at,
  coalesce(vs_lat.sources_json, '[]'::json) as sources_json
`;

const EPISODE_WITH_SOURCES_JOIN = `
  left join lateral (
    select json_agg(
      json_build_object(
        'id', vs.id,
        'episodeId', vs.episode_id,
        'provider', vs.provider,
        'sourceUrl', vs.source_url,
        'label', vs.label,
        'priority', vs.priority,
        'createdAt', vs.created_at
      ) order by vs.priority asc
    ) as sources_json
    from public.video_sources vs
    where vs.episode_id = e.id
  ) vs_lat on true
`;

function mapMovieWithStats(row: SqlMovieAggRow): MovieWithStats {
  const genres: Genre[] = Array.isArray(row.genres_json) ? row.genres_json : [];
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    originalTitle: row.original_title,
    synopsis: row.synopsis,
    year: row.year === null ? null : Number(row.year),
    country: row.country,
    director: row.director,
    cast: Array.isArray(row.cast) ? row.cast : [],
    posterUrl: row.poster_url,
    backdropUrl: row.backdrop_url,
    trailerUrl: row.trailer_url,
    status: row.status,
    releaseStatus: row.release_status,
    totalEpisodes: row.total_episodes === null ? null : Number(row.total_episodes),
    subtitleLabel: row.subtitle_label,
    isFeatured: Boolean(row.is_featured),
    sortOrder: Number(row.sort_order ?? 0),
    publishedAt: toIsoOrNull(row.published_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    genres,
    episodeCount: Number(row.episode_count ?? 0),
    publishedEpisodeCount: Number(row.published_episode_count ?? 0),
  };
}

function mapEpisodeAgg(row: SqlEpisodeAggRow): Episode {
  const rawSources = Array.isArray(row.sources_json) ? row.sources_json : [];
  const sources: VideoSource[] = rawSources.map((s) => ({
    id: s.id,
    episodeId: s.episodeId,
    provider: s.provider,
    sourceUrl: s.sourceUrl,
    label: s.label,
    priority: Number(s.priority ?? 0),
    createdAt: toIso(s.createdAt),
  }));

  return {
    id: row.id,
    movieId: row.movie_id,
    episodeNumber: Number(row.episode_number),
    title: row.title,
    slug: row.slug,
    releaseDate: toDateOnlyOrNull(row.release_date),
    status: row.status,
    description: row.description,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    sources,
  };
}

function mapScheduleAgg(row: SqlScheduleAggRow): ScheduleEvent {
  return {
    id: row.id,
    movieId: row.movie_id,
    episodeId: row.episode_id,
    episodeNumber: row.episode_number === null ? null : Number(row.episode_number),
    scheduledAt: toIso(row.scheduled_at),
    status: row.status,
    note: row.note,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    movie: row.movie_slug
      ? {
          id: row.movie_id,
          slug: row.movie_slug,
          title: row.movie_title ?? "",
          posterUrl: row.movie_poster_url ?? null,
        }
      : null,
    episode:
      row.episode_id && row.ep_slug
        ? {
            id: row.episode_id,
            slug: row.ep_slug,
            title: row.ep_title ?? "",
            episodeNumber: Number(row.ep_number ?? 1),
            status: row.ep_status ?? "published",
          }
        : null,
  };
}

function mapPostAgg(row: SqlPostAggRow): Post {
  const movies = Array.isArray(row.movies_json) ? row.movies_json : [];
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    excerpt: row.excerpt,
    content: row.content ?? "",
    coverImageUrl: row.cover_image_url,
    type: row.type,
    status: row.status,
    weekStart: toDateOnlyOrNull(row.week_start),
    publishedAt: toIsoOrNull(row.published_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    movies,
  };
}

const EMPTY_SETTINGS: SiteSettings = {
  siteName: "Ghiền Phim",
  siteDescription: null,
  logoUrl: null,
  contactEmail: null,
  contactNote: null,
  seoTitle: null,
  seoDescription: null,
  ogImageUrl: null,
  featuredMovieId: null,
  donateConfig: { ...DONATE_CONFIG },
  updatedAt: new Date().toISOString(),
};

function isDuplicateError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  const msg = String((err as { message?: string }).message ?? "");
  return code === "23505" || /duplicate key/i.test(msg);
}

/**
 * Cài đặt DataStore siêu tốc cho Vercel / Neon Postgres.
 *
 * Mọi hàm đọc lớn (`listMovies`, `getEpisodeBySlug`, `getScheduleForWeek`,
 * `listPosts`, `getDashboardStats`) đều được gộp thành **ĐÚNG 1 VÒNG TRÒN SQL**
 * thay vì 3–9 vòng tuần tự qua HTTP REST như trước.
 */
export function createNeonStore(): DataStore {
  async function syncMovieGenres(movieId: string, genreIds: string[]): Promise<void> {
    const sql = getSql();
    await sql`delete from public.movie_genres where movie_id = ${movieId}::uuid`;
    const uniqueIds = Array.from(new Set(genreIds.filter(isUuid)));
    if (uniqueIds.length === 0) return;
    await sql`
      insert into public.movie_genres (movie_id, genre_id)
      select ${movieId}::uuid, unnest(${uniqueIds}::uuid[])
      on conflict do nothing
    `;
  }

  async function syncEpisodeSources(
    episodeId: string,
    sources: EpisodeInput["sources"],
  ): Promise<void> {
    const sql = getSql();
    await sql`delete from public.video_sources where episode_id = ${episodeId}::uuid`;
    if (sources.length === 0) return;

    const values: unknown[] = [];
    const placeholders: string[] = [];
    sources.forEach((s, idx) => {
      const base = idx * 5;
      placeholders.push(`($${base + 1}::uuid, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::int)`);
      values.push(episodeId, s.provider, s.sourceUrl, s.label, s.priority);
    });

    await queryRows(
      `insert into public.video_sources (episode_id, provider, source_url, label, priority)
       values ${placeholders.join(", ")}`,
      values,
    );
  }

  async function syncPostMovies(postId: string, movieIds: string[]): Promise<void> {
    const sql = getSql();
    await sql`delete from public.post_movies where post_id = ${postId}::uuid`;
    const uniqueIds = Array.from(new Set(movieIds.filter(isUuid)));
    if (uniqueIds.length === 0) return;
    await sql`
      insert into public.post_movies (post_id, movie_id)
      select ${postId}::uuid, unnest(${uniqueIds}::uuid[])
      on conflict do nothing
    `;
  }

  return {
    mode: "postgres",

    async getSettings(): Promise<SiteSettings> {
      try {
        const sql = getSql();
        const rows = await sql`select * from public.site_settings where id = 1 limit 1`;
        const row = rows[0] as Record<string, unknown> | undefined;
        if (!row) return EMPTY_SETTINGS;

        const { contactNote, donateConfig } = parseContactNoteAndDonate(
          (row.contact_note as string) ?? null,
        );
        return {
          siteName: (row.site_name as string) ?? EMPTY_SETTINGS.siteName,
          siteDescription: (row.site_description as string) ?? null,
          logoUrl: (row.logo_url as string) ?? null,
          contactEmail: (row.contact_email as string) ?? null,
          contactNote,
          seoTitle: (row.seo_title as string) ?? null,
          seoDescription: (row.seo_description as string) ?? null,
          ogImageUrl: (row.og_image_url as string) ?? null,
          featuredMovieId: (row.featured_movie_id as string) ?? null,
          donateConfig,
          updatedAt: toIso(row.updated_at ?? EMPTY_SETTINGS.updatedAt),
        };
      } catch (err) {
        console.warn("[neon-store] Lỗi đọc site_settings, dùng mặc định:", err);
        return EMPTY_SETTINGS;
      }
    },

    async updateSettings(patch): Promise<SiteSettings> {
      const current = await this.getSettings();
      const nextSiteName = patch.siteName !== undefined ? patch.siteName : current.siteName;
      const nextSiteDescription =
        patch.siteDescription !== undefined ? patch.siteDescription : current.siteDescription;
      const nextLogoUrl = patch.logoUrl !== undefined ? patch.logoUrl : current.logoUrl;
      const nextContactEmail =
        patch.contactEmail !== undefined ? patch.contactEmail : current.contactEmail;
      const nextNote =
        patch.contactNote !== undefined ? patch.contactNote : current.contactNote;
      const nextDonate =
        patch.donateConfig !== undefined ? patch.donateConfig : current.donateConfig;
      const serializedNote = serializeContactNoteWithDonate(nextNote, nextDonate);
      const nextSeoTitle = patch.seoTitle !== undefined ? patch.seoTitle : current.seoTitle;
      const nextSeoDescription =
        patch.seoDescription !== undefined ? patch.seoDescription : current.seoDescription;
      const nextOgImageUrl =
        patch.ogImageUrl !== undefined ? patch.ogImageUrl : current.ogImageUrl;
      const nextFeaturedMovieId =
        patch.featuredMovieId !== undefined ? patch.featuredMovieId : current.featuredMovieId;

      const sql = getSql();
      await sql`
        insert into public.site_settings (
          id, site_name, site_description, logo_url, contact_email, contact_note,
          seo_title, seo_description, og_image_url, featured_movie_id, updated_at
        )
        values (
          1, ${nextSiteName}, ${nextSiteDescription}, ${nextLogoUrl}, ${nextContactEmail},
          ${serializedNote}, ${nextSeoTitle}, ${nextSeoDescription}, ${nextOgImageUrl},
          ${nextFeaturedMovieId && isUuid(nextFeaturedMovieId) ? nextFeaturedMovieId : null},
          now()
        )
        on conflict (id) do update set
          site_name = excluded.site_name,
          site_description = excluded.site_description,
          logo_url = excluded.logo_url,
          contact_email = excluded.contact_email,
          contact_note = excluded.contact_note,
          seo_title = excluded.seo_title,
          seo_description = excluded.seo_description,
          og_image_url = excluded.og_image_url,
          featured_movie_id = excluded.featured_movie_id,
          updated_at = now()
      `;

      return this.getSettings();
    },

    async getGenres(): Promise<Genre[]> {
      const sql = getSql();
      const rows = await sql`
        select id, name, slug, description, sort_order
        from public.genres
        order by sort_order asc, name asc
      `;
      return (rows as Array<Record<string, unknown>>).map((r) => ({
        id: String(r.id),
        name: String(r.name),
        slug: String(r.slug),
        description: (r.description as string) ?? null,
        sortOrder: Number(r.sort_order ?? 0),
      }));
    },

    async getMovieGenres(): Promise<Map<string, Genre[]>> {
      const sql = getSql();
      const rows = await sql`
        select mg.movie_id, g.id, g.name, g.slug, g.description, g.sort_order
        from public.movie_genres mg
        join public.genres g on g.id = mg.genre_id
        order by g.sort_order asc
      `;
      const map = new Map<string, Genre[]>();
      for (const r of rows as Array<Record<string, unknown>>) {
        const movieId = String(r.movie_id);
        const list = map.get(movieId) ?? [];
        list.push({
          id: String(r.id),
          name: String(r.name),
          slug: String(r.slug),
          description: (r.description as string) ?? null,
          sortOrder: Number(r.sort_order ?? 0),
        });
        map.set(movieId, list);
      }
      return map;
    },

    async createGenre(input: GenreInput): Promise<Genre> {
      const sql = getSql();
      try {
        const rows = await sql`
          insert into public.genres (name, slug, description, sort_order)
          values (
            ${input.name.trim()},
            ${input.slug.trim()},
            ${input.description?.trim() || null},
            coalesce(${input.sortOrder ?? null}::int, (select coalesce(max(sort_order), 0) + 1 from public.genres))
          )
          returning id, name, slug, description, sort_order
        `;
        const r = rows[0] as Record<string, unknown>;
        return {
          id: String(r.id),
          name: String(r.name),
          slug: String(r.slug),
          description: (r.description as string) ?? null,
          sortOrder: Number(r.sort_order ?? 0),
        };
      } catch (err) {
        if (isDuplicateError(err)) {
          throw new Error("Slug hoặc tên thể loại này đã tồn tại.");
        }
        throw err;
      }
    },

    async updateGenre(id: string, input: GenreInput): Promise<Genre> {
      const sql = getSql();
      try {
        const rows = await sql`
          update public.genres
          set
            name = ${input.name.trim()},
            slug = ${input.slug.trim()},
            description = ${input.description?.trim() || null},
            sort_order = coalesce(${input.sortOrder ?? null}::int, sort_order)
          where id = ${id}::uuid
          returning id, name, slug, description, sort_order
        `;
        const r = rows[0] as Record<string, unknown> | undefined;
        if (!r) throw new Error("Không tìm thấy thể loại.");
        return {
          id: String(r.id),
          name: String(r.name),
          slug: String(r.slug),
          description: (r.description as string) ?? null,
          sortOrder: Number(r.sort_order ?? 0),
        };
      } catch (err) {
        if (isDuplicateError(err)) {
          throw new Error("Slug hoặc tên thể loại này đã tồn tại.");
        }
        throw err;
      }
    },

    async deleteGenre(id: string): Promise<void> {
      const sql = getSql();
      await sql`delete from public.genres where id = ${id}::uuid`;
    },

    /**
     * Liệt kê phim công khai + tổng số dòng + thể loại + đếm tập chỉ trong ĐÚNG 1 CÂU SQL!
     * Kể cả sắp xếp theo thể loại (`sort === 'genre'`) cũng xử lý trực tiếp trên Postgres.
     */
    async listMovies(filters: MovieFilters): Promise<MovieListResult> {
      const perPage = filters.perPage ?? 12;
      const page = Math.max(1, filters.page ?? 1);
      const offset = (page - 1) * perPage;

      const conditions: string[] = [`m.status = 'published'`];
      const params: unknown[] = [];

      if (filters.query && filters.query.trim()) {
        params.push(`%${filters.query.trim()}%`);
        const idx = params.length;
        conditions.push(`(m.title ilike $${idx} or coalesce(m.original_title, '') ilike $${idx})`);
      }

      if (filters.releaseStatus && filters.releaseStatus !== "all") {
        params.push(filters.releaseStatus);
        conditions.push(`m.release_status = $${params.length}`);
      }

      if (filters.year) {
        params.push(filters.year);
        conditions.push(`m.year = $${params.length}::int`);
      }

      if (filters.genre) {
        params.push(filters.genre);
        conditions.push(`exists (
          select 1 from public.movie_genres mg_f
          join public.genres g_f on g_f.id = mg_f.genre_id
          where mg_f.movie_id = m.id and g_f.slug = $${params.length}
        )`);
      }

      let orderClause = `m.updated_at desc`;
      if (filters.sort === "newest") {
        orderClause = `m.created_at desc`;
      } else if (filters.sort === "year") {
        orderClause = `m.year desc nulls last, m.updated_at desc`;
      } else if (filters.sort === "genre") {
        orderClause = `coalesce((
          select min(g_s.sort_order)
          from public.movie_genres mg_s
          join public.genres g_s on g_s.id = mg_s.genre_id
          where mg_s.movie_id = m.id
        ), 999999) asc, m.title asc`;
      }

      params.push(perPage, offset);
      const limitIdx = params.length - 1;
      const offsetIdx = params.length;

      const query = `
        with filtered as (
          select m.*, count(*) over()::int as total_count
          from public.movies m
          where ${conditions.join(" and ")}
          order by ${orderClause}
          limit $${limitIdx}::int offset $${offsetIdx}::int
        )
        select
          ${MOVIE_WITH_STATS_SELECT.replace(/\bm\./g, "m.")},
          m.total_count
        from filtered m
        ${MOVIE_WITH_STATS_JOINS}
        order by ${orderClause}
      `;

      const rows = await queryRows<SqlMovieAggRow>(query, params);
      if (rows.length === 0) {
        // Nếu trang > 1 mà rỗng, kiểm tra tổng số thật
        if (page > 1) {
          const countRows = await queryRows<{ c: number }>(
            `select count(*)::int as c from public.movies m where ${conditions.join(" and ")}`,
            params.slice(0, -2),
          );
          const total = Number(countRows[0]?.c ?? 0);
          return {
            movies: [],
            total,
            page,
            perPage,
            totalPages: Math.max(1, Math.ceil(total / perPage)),
          };
        }
        return { movies: [], total: 0, page, perPage, totalPages: 1 };
      }

      const total = Number(rows[0]?.total_count ?? rows.length);
      const movies = rows.map(mapMovieWithStats);

      return {
        movies,
        total,
        page,
        perPage,
        totalPages: Math.max(1, Math.ceil(total / perPage)),
      };
    },

    async listMovieYears(): Promise<number[]> {
      const sql = getSql();
      const rows = await sql`
        select distinct year
        from public.movies
        where status = 'published' and year is not null
        order by year desc
      `;
      return (rows as Array<{ year: number }>).map((r) => Number(r.year));
    },

    async getMovieBySlug(slug: string): Promise<MovieWithStats | null> {
      const rows = await queryRows<SqlMovieAggRow>(
        `select ${MOVIE_WITH_STATS_SELECT}
         from public.movies m
         ${MOVIE_WITH_STATS_JOINS}
         where m.slug = $1
         limit 1`,
        [slug],
      );
      return rows[0] ? mapMovieWithStats(rows[0]) : null;
    },

    async getMovieById(id: string): Promise<MovieWithStats | null> {
      if (!isUuid(id)) return null;
      const rows = await queryRows<SqlMovieAggRow>(
        `select ${MOVIE_WITH_STATS_SELECT}
         from public.movies m
         ${MOVIE_WITH_STATS_JOINS}
         where m.id = $1::uuid
         limit 1`,
        [id],
      );
      return rows[0] ? mapMovieWithStats(rows[0]) : null;
    },

    async getRelatedMovies(movie: MovieWithStats, limit = 8): Promise<MovieWithStats[]> {
      const genreIds = movie.genres.map((g) => g.id).filter(isUuid);
      if (genreIds.length === 0) {
        const rows = await queryRows<SqlMovieAggRow>(
          `select ${MOVIE_WITH_STATS_SELECT}
           from public.movies m
           ${MOVIE_WITH_STATS_JOINS}
           where m.status = 'published' and m.id <> $1::uuid
           order by m.updated_at desc
           limit $2::int`,
          [movie.id, limit],
        );
        return rows.map(mapMovieWithStats);
      }

      const rows = await queryRows<SqlMovieAggRow>(
        `with matched as (
           select mg.movie_id, count(*)::int as overlap_score
           from public.movie_genres mg
           where mg.genre_id = any($1::uuid[]) and mg.movie_id <> $2::uuid
           group by mg.movie_id
         )
         select ${MOVIE_WITH_STATS_SELECT}
         from matched mc
         join public.movies m on m.id = mc.movie_id
         ${MOVIE_WITH_STATS_JOINS}
         where m.status = 'published'
         order by mc.overlap_score desc, m.updated_at desc
         limit $3::int`,
        [genreIds, movie.id, limit],
      );
      return rows.map(mapMovieWithStats);
    },

    async listAllMoviesForAdmin(): Promise<MovieWithStats[]> {
      const rows = await queryRows<SqlMovieAggRow>(
        `select ${MOVIE_WITH_STATS_SELECT}
         from public.movies m
         ${MOVIE_WITH_STATS_JOINS}
         order by m.sort_order asc, m.created_at desc`,
      );
      return rows.map(mapMovieWithStats);
    },

    async createMovie(input: MovieInput): Promise<Movie> {
      const sql = getSql();
      try {
        const inserted = await sql`
          insert into public.movies (
            slug, title, original_title, synopsis, year, country, director, "cast",
            poster_url, backdrop_url, trailer_url, status, release_status,
            total_episodes, subtitle_label, is_featured, sort_order, published_at
          )
          values (
            ${input.slug},
            ${input.title},
            ${input.originalTitle ?? null},
            ${input.synopsis ?? null},
            ${input.year ?? null},
            ${input.country ?? "Trung Quốc"},
            ${input.director ?? null},
            ${input.cast ?? []},
            ${input.posterUrl ?? null},
            ${input.backdropUrl ?? null},
            ${input.trailerUrl ?? null},
            ${input.status},
            ${input.releaseStatus},
            ${input.totalEpisodes ?? null},
            ${input.subtitleLabel ?? null},
            ${input.isFeatured ?? false},
            coalesce(${input.sortOrder ?? null}::int, (select count(*)::int from public.movies)),
            ${input.status === "published" ? new Date().toISOString() : null}
          )
          returning id
        `;
        const movieId = String((inserted[0] as { id: string }).id);
        await syncMovieGenres(movieId, input.genreIds);
        const created = await this.getMovieById(movieId);
        if (!created) throw new Error("Không nạp lại được phim vừa tạo.");
        return created;
      } catch (err) {
        if (isDuplicateError(err)) {
          throw new Error("Slug phim này đã tồn tại. Hãy chọn slug khác.");
        }
        throw err;
      }
    },

    async updateMovie(id: string, input: MovieInput): Promise<Movie> {
      const sql = getSql();
      try {
        await sql`
          update public.movies
          set
            slug = ${input.slug},
            title = ${input.title},
            original_title = ${input.originalTitle ?? null},
            synopsis = ${input.synopsis ?? null},
            year = ${input.year ?? null},
            country = ${input.country ?? "Trung Quốc"},
            director = ${input.director ?? null},
            "cast" = ${input.cast ?? []},
            poster_url = ${input.posterUrl ?? null},
            backdrop_url = ${input.backdropUrl ?? null},
            trailer_url = ${input.trailerUrl ?? null},
            status = ${input.status},
            release_status = ${input.releaseStatus},
            total_episodes = ${input.totalEpisodes ?? null},
            subtitle_label = ${input.subtitleLabel ?? null},
            is_featured = ${input.isFeatured ?? false},
            sort_order = coalesce(${input.sortOrder ?? null}::int, sort_order),
            published_at = case
              when ${input.status} = 'published' and published_at is null then now()
              when ${input.status} = 'draft' then null
              else published_at
            end
          where id = ${id}::uuid
        `;
        await syncMovieGenres(id, input.genreIds);
        const updated = await this.getMovieById(id);
        if (!updated) throw new Error("Không tìm thấy phim sau khi cập nhật.");
        return updated;
      } catch (err) {
        if (isDuplicateError(err)) {
          throw new Error("Slug phim này đã tồn tại. Hãy chọn slug khác.");
        }
        throw err;
      }
    },

    async deleteMovie(id: string): Promise<void> {
      const sql = getSql();
      await sql`delete from public.movies where id = ${id}::uuid`;
    },

    async listEpisodes(movieId: string): Promise<Episode[]> {
      if (!isUuid(movieId)) return [];
      const rows = await queryRows<SqlEpisodeAggRow>(
        `select ${EPISODE_WITH_SOURCES_SELECT}
         from public.episodes e
         ${EPISODE_WITH_SOURCES_JOIN}
         where e.movie_id = $1::uuid
         order by e.episode_number asc`,
        [movieId],
      );
      return sortEpisodes(rows.map(mapEpisodeAgg));
    },

    /**
     * Nạp trang xem phim (`/xem/[movieSlug]/[episodeSlug]`) chỉ bằng **1 VÒNG SQL DUY NHẤT**:
     * phim + thể loại + toàn bộ danh sách tập anh em + video_sources.
     */
    async getEpisodeBySlug(movieSlug: string, episodeSlug: string) {
      const rows = await queryRows<{
        movie_row: SqlMovieAggRow | null;
        episodes_json: SqlEpisodeAggRow[] | null;
      }>(
        `with target_movie as (
           select ${MOVIE_WITH_STATS_SELECT}
           from public.movies m
           ${MOVIE_WITH_STATS_JOINS}
           where m.slug = $1 and m.status = 'published'
           limit 1
         )
         select
           row_to_json(tm.*) as movie_row,
           coalesce((
             select json_agg(ep_item order by ep_item.episode_number asc)
             from (
               select ${EPISODE_WITH_SOURCES_SELECT}
               from public.episodes e
               ${EPISODE_WITH_SOURCES_JOIN}
               where e.movie_id = tm.id
             ) ep_item
           ), '[]'::json) as episodes_json
         from target_movie tm`,
        [movieSlug],
      );

      const first = rows[0];
      if (!first || !first.movie_row) return null;

      const siblings = sortEpisodes(
        (Array.isArray(first.episodes_json) ? first.episodes_json : []).map(mapEpisodeAgg),
      );
      const episode = siblings.find((e) => e.slug === episodeSlug && e.status === "published");
      if (!episode) return null;

      const movie = mapMovieWithStats(first.movie_row);
      return { episode, movie, siblings };
    },

    async getLatestPublishedEpisode(movieId: string): Promise<Episode | null> {
      if (!isUuid(movieId)) return null;
      const episodes = await this.listEpisodes(movieId);
      const published = episodes.filter((e) => e.status === "published");
      return published[published.length - 1] ?? null;
    },

    async createEpisode(input: EpisodeInput): Promise<Episode> {
      const sql = getSql();
      try {
        const inserted = await sql`
          insert into public.episodes (
            movie_id, episode_number, title, slug, release_date, status, description
          )
          values (
            ${input.movieId}::uuid,
            ${input.episodeNumber}::int,
            ${input.title},
            ${input.slug},
            ${input.releaseDate || null},
            ${input.status},
            ${input.description ?? null}
          )
          returning id
        `;
        const episodeId = String((inserted[0] as { id: string }).id);
        await syncEpisodeSources(episodeId, input.sources);

        // Chạm nhẹ updated_at của phim cha để phim tự nhảy lên đầu mục "Mới cập nhật"
        await sql`update public.movies set updated_at = now() where id = ${input.movieId}::uuid`;

        const rows = await queryRows<SqlEpisodeAggRow>(
          `select ${EPISODE_WITH_SOURCES_SELECT}
           from public.episodes e
           ${EPISODE_WITH_SOURCES_JOIN}
           where e.id = $1::uuid`,
          [episodeId],
        );
        return mapEpisodeAgg(rows[0]!);
      } catch (err) {
        if (isDuplicateError(err)) {
          throw new Error("Số tập hoặc slug tập này đã tồn tại trong bộ phim.");
        }
        throw err;
      }
    },

    async updateEpisode(id: string, input: EpisodeInput): Promise<Episode> {
      const sql = getSql();
      try {
        await sql`
          update public.episodes
          set
            movie_id = ${input.movieId}::uuid,
            episode_number = ${input.episodeNumber}::int,
            title = ${input.title},
            slug = ${input.slug},
            release_date = ${input.releaseDate || null},
            status = ${input.status},
            description = ${input.description ?? null}
          where id = ${id}::uuid
        `;
        await syncEpisodeSources(id, input.sources);

        const rows = await queryRows<SqlEpisodeAggRow>(
          `select ${EPISODE_WITH_SOURCES_SELECT}
           from public.episodes e
           ${EPISODE_WITH_SOURCES_JOIN}
           where e.id = $1::uuid`,
          [id],
        );
        if (!rows[0]) throw new Error("Không tìm thấy tập phim sau khi cập nhật.");
        return mapEpisodeAgg(rows[0]);
      } catch (err) {
        if (isDuplicateError(err)) {
          throw new Error("Số tập hoặc slug tập này đã tồn tại trong bộ phim.");
        }
        throw err;
      }
    },

    async deleteEpisode(id: string): Promise<void> {
      const sql = getSql();
      await sql`delete from public.episodes where id = ${id}::uuid`;
    },

    async getScheduleForWeek(weekStart: string): Promise<ScheduleWeek> {
      const { startIso, endIso } = getWeekUtcRange(weekStart);
      const rows = await queryRows<SqlScheduleAggRow>(
        `select
           se.*,
           m.slug as movie_slug, m.title as movie_title, m.poster_url as movie_poster_url,
           e.slug as ep_slug, e.title as ep_title, e.episode_number as ep_number, e.status as ep_status
         from public.schedule_events se
         left join public.movies m on m.id = se.movie_id
         left join public.episodes e on e.id = se.episode_id
         where se.scheduled_at >= $1::timestamptz and se.scheduled_at < $2::timestamptz
         order by se.scheduled_at asc`,
        [startIso, endIso],
      );

      return {
        weekStart,
        weekEnd: addDays(weekStart, 6),
        events: rows.map(mapScheduleAgg),
      };
    },

    async listUpcomingSchedule(limit = 10): Promise<ScheduleEvent[]> {
      const rows = await queryRows<SqlScheduleAggRow>(
        `select
           se.*,
           m.slug as movie_slug, m.title as movie_title, m.poster_url as movie_poster_url
         from public.schedule_events se
         left join public.movies m on m.id = se.movie_id
         where se.scheduled_at >= now()
         order by se.scheduled_at asc
         limit $1::int`,
        [limit],
      );
      return rows.map(mapScheduleAgg);
    },

    async listAllScheduleEvents(): Promise<ScheduleEvent[]> {
      const rows = await queryRows<SqlScheduleAggRow>(
        `select
           se.*,
           m.slug as movie_slug, m.title as movie_title, m.poster_url as movie_poster_url
         from public.schedule_events se
         left join public.movies m on m.id = se.movie_id
         order by se.scheduled_at desc`,
      );
      return rows.map(mapScheduleAgg);
    },

    async createScheduleEvent(input: ScheduleEventInput): Promise<ScheduleEvent> {
      const rows = await queryRows<SqlScheduleAggRow>(
        `with ins as (
           insert into public.schedule_events (
             movie_id, episode_id, episode_number, scheduled_at, status, note
           )
           values (
             $1::uuid,
             $2::uuid,
             $3::int,
             $4::timestamptz,
             $5,
             $6
           )
           returning *
         )
         select
           ins.*,
           m.slug as movie_slug, m.title as movie_title, m.poster_url as movie_poster_url
         from ins
         left join public.movies m on m.id = ins.movie_id`,
        [
          input.movieId,
          input.episodeId && isUuid(input.episodeId) ? input.episodeId : null,
          input.episodeNumber ?? null,
          input.scheduledAt,
          input.status,
          input.note ?? null,
        ],
      );
      return mapScheduleAgg(rows[0]!);
    },

    async updateScheduleEvent(id: string, input: ScheduleEventInput): Promise<ScheduleEvent> {
      const rows = await queryRows<SqlScheduleAggRow>(
        `with upd as (
           update public.schedule_events
           set
             movie_id = $2::uuid,
             episode_id = $3::uuid,
             episode_number = $4::int,
             scheduled_at = $5::timestamptz,
             status = $6,
             note = $7
           where id = $1::uuid
           returning *
         )
         select
           upd.*,
           m.slug as movie_slug, m.title as movie_title, m.poster_url as movie_poster_url
         from upd
         left join public.movies m on m.id = upd.movie_id`,
        [
          id,
          input.movieId,
          input.episodeId && isUuid(input.episodeId) ? input.episodeId : null,
          input.episodeNumber ?? null,
          input.scheduledAt,
          input.status,
          input.note ?? null,
        ],
      );
      if (!rows[0]) throw new Error("Không tìm thấy lịch chiếu.");
      return mapScheduleAgg(rows[0]);
    },

    async deleteScheduleEvent(id: string): Promise<void> {
      const sql = getSql();
      await sql`delete from public.schedule_events where id = ${id}::uuid`;
    },

    async listPosts(options): Promise<Post[]> {
      const conditions: string[] = [`p.status = 'published'`];
      const params: unknown[] = [];

      if (options?.type) {
        params.push(options.type);
        conditions.push(`p.type = $${params.length}`);
      }

      let limitClause = "";
      if (options?.limit) {
        params.push(options.limit);
        limitClause = `limit $${params.length}::int`;
      }

      const rows = await queryRows<SqlPostAggRow>(
        `select
           p.id, p.slug, p.title, p.excerpt, p.cover_image_url, p.type, p.status,
           p.week_start, p.published_at, p.created_at, p.updated_at,
           coalesce(pm_lat.movies_json, '[]'::json) as movies_json
         from public.posts p
         left join lateral (
           select json_agg(
             json_build_object(
               'id', m.id,
               'slug', m.slug,
               'title', m.title,
               'posterUrl', m.poster_url
             )
           ) as movies_json
           from public.post_movies pm
           join public.movies m on m.id = pm.movie_id
           where pm.post_id = p.id
         ) pm_lat on true
         where ${conditions.join(" and ")}
         order by p.published_at desc nulls last, p.created_at desc
         ${limitClause}`,
        params,
      );

      return rows.map(mapPostAgg);
    },

    async listAllPostsForAdmin(): Promise<Post[]> {
      const rows = await queryRows<SqlPostAggRow>(
        `select
           p.id, p.slug, p.title, p.excerpt, p.cover_image_url, p.type, p.status,
           p.week_start, p.published_at, p.created_at, p.updated_at,
           coalesce(pm_lat.movies_json, '[]'::json) as movies_json
         from public.posts p
         left join lateral (
           select json_agg(
             json_build_object(
               'id', m.id,
               'slug', m.slug,
               'title', m.title,
               'posterUrl', m.poster_url
             )
           ) as movies_json
           from public.post_movies pm
           join public.movies m on m.id = pm.movie_id
           where pm.post_id = p.id
         ) pm_lat on true
         order by p.updated_at desc`,
      );
      return rows.map(mapPostAgg);
    },

    async getPostBySlug(slug: string): Promise<Post | null> {
      const rows = await queryRows<SqlPostAggRow>(
        `select
           p.*,
           coalesce(pm_lat.movies_json, '[]'::json) as movies_json
         from public.posts p
         left join lateral (
           select json_agg(
             json_build_object(
               'id', m.id,
               'slug', m.slug,
               'title', m.title,
               'posterUrl', m.poster_url
             )
           ) as movies_json
           from public.post_movies pm
           join public.movies m on m.id = pm.movie_id
           where pm.post_id = p.id
         ) pm_lat on true
         where p.slug = $1 and p.status = 'published'
         limit 1`,
        [slug],
      );
      return rows[0] ? mapPostAgg(rows[0]) : null;
    },

    async getPostById(id: string): Promise<Post | null> {
      if (!isUuid(id)) return null;
      const rows = await queryRows<SqlPostAggRow>(
        `select
           p.*,
           coalesce(pm_lat.movies_json, '[]'::json) as movies_json
         from public.posts p
         left join lateral (
           select json_agg(
             json_build_object(
               'id', m.id,
               'slug', m.slug,
               'title', m.title,
               'posterUrl', m.poster_url
             )
           ) as movies_json
           from public.post_movies pm
           join public.movies m on m.id = pm.movie_id
           where pm.post_id = p.id
         ) pm_lat on true
         where p.id = $1::uuid
         limit 1`,
        [id],
      );
      return rows[0] ? mapPostAgg(rows[0]) : null;
    },

    async createPost(input: PostInput): Promise<Post> {
      const sql = getSql();
      try {
        const inserted = await sql`
          insert into public.posts (
            slug, title, excerpt, content, cover_image_url, type, status, week_start, published_at
          )
          values (
            ${input.slug},
            ${input.title},
            ${input.excerpt ?? null},
            ${input.content},
            ${input.coverImageUrl ?? null},
            ${input.type},
            ${input.status},
            ${input.weekStart || null},
            ${input.status === "published" ? new Date().toISOString() : null}
          )
          returning id
        `;
        const postId = String((inserted[0] as { id: string }).id);
        await syncPostMovies(postId, input.movieIds);
        const post = await this.getPostById(postId);
        if (!post) throw new Error("Không nạp lại được bài viết vừa tạo.");
        return post;
      } catch (err) {
        if (isDuplicateError(err)) {
          throw new Error("Slug bài viết này đã tồn tại.");
        }
        throw err;
      }
    },

    async updatePost(id: string, input: PostInput): Promise<Post> {
      const sql = getSql();
      try {
        await sql`
          update public.posts
          set
            slug = ${input.slug},
            title = ${input.title},
            excerpt = ${input.excerpt ?? null},
            content = ${input.content},
            cover_image_url = ${input.coverImageUrl ?? null},
            type = ${input.type},
            status = ${input.status},
            week_start = ${input.weekStart || null},
            published_at = case
              when ${input.status} = 'published' and published_at is null then now()
              when ${input.status} = 'draft' then null
              else published_at
            end
          where id = ${id}::uuid
        `;
        await syncPostMovies(id, input.movieIds);
        const post = await this.getPostById(id);
        if (!post) throw new Error("Không tìm thấy bài viết sau khi cập nhật.");
        return post;
      } catch (err) {
        if (isDuplicateError(err)) {
          throw new Error("Slug bài viết này đã tồn tại.");
        }
        throw err;
      }
    },

    async deletePost(id: string): Promise<void> {
      const sql = getSql();
      await sql`delete from public.posts where id = ${id}::uuid`;
    },

    /**
     * Tổng hợp toàn bộ số liệu Dashboard Admin chỉ trong 2 truy vấn song song thay vì 9 truy vấn rời!
     */
    async getDashboardStats(): Promise<DashboardStats> {
      const [countsRows, recentMoviesRows, recentPostsRows, upcomingEvents] = await Promise.all([
        queryRows<{
          movie_count: number;
          published_movie_count: number;
          episode_count: number;
          published_episode_count: number;
          post_count: number;
          upcoming_schedule_count: number;
        }>(`
          select
            (select count(*)::int from public.movies) as movie_count,
            (select count(*)::int from public.movies where status = 'published') as published_movie_count,
            (select count(*)::int from public.episodes) as episode_count,
            (select count(*)::int from public.episodes where status = 'published') as published_episode_count,
            (select count(*)::int from public.posts) as post_count,
            (select count(*)::int from public.schedule_events where scheduled_at >= now() and status = 'scheduled') as upcoming_schedule_count
        `),
        queryRows<SqlMovieAggRow>(`
          select ${MOVIE_WITH_STATS_SELECT}
          from public.movies m
          ${MOVIE_WITH_STATS_JOINS}
          order by m.updated_at desc
          limit 5
        `),
        queryRows<SqlPostAggRow>(`
          select
            p.id, p.slug, p.title, p.excerpt, p.cover_image_url, p.type, p.status,
            p.week_start, p.published_at, p.created_at, p.updated_at
          from public.posts p
          order by p.updated_at desc
          limit 5
        `),
        this.listUpcomingSchedule(5),
      ]);

      const c = countsRows[0];
      return {
        movieCount: Number(c?.movie_count ?? 0),
        publishedMovieCount: Number(c?.published_movie_count ?? 0),
        episodeCount: Number(c?.episode_count ?? 0),
        publishedEpisodeCount: Number(c?.published_episode_count ?? 0),
        postCount: Number(c?.post_count ?? 0),
        upcomingScheduleCount: Number(c?.upcoming_schedule_count ?? 0),
        recentMovies: recentMoviesRows.map(mapMovieWithStats),
        recentPosts: recentPostsRows.map(mapPostAgg),
        upcomingEvents,
      };
    },
  };
}

let singletonNeonStore: DataStore | null = null;

export function getNeonStore(): DataStore {
  if (!singletonNeonStore) {
    singletonNeonStore = createNeonStore();
  }
  return singletonNeonStore;
}
