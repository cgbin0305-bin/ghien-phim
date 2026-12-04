-- =============================================================================
-- Ghiền Phim — Schema cơ sở dữ liệu PostgreSQL chuẩn cho Vercel / Neon Postgres
--
-- Thiết kế tối ưu tốc độ phản hồi:
--  1. Độc lập hoàn toàn (không phụ thuộc auth.users của Supabase).
--  2. Bổ sung bảng `admin_users` (băm mật khẩu scrypt chuẩn mật mã học).
--  3. Bổ sung cột `views`, `reactions` trực tiếp trên `movies` và bảng `broken_reports`
--     cùng hàm nguyên tử `increment_movie_view` / `increment_movie_reaction`.
--  4. Đầy đủ chỉ mục kép (Composite Index) cho truy vấn 1-vòng O(log N).
-- =============================================================================

create extension if not exists "pgcrypto";

-- -----------------------------------------------------------------------------
-- 1. admin_users: Tài khoản quản trị độc lập (thay thế Supabase Auth + profiles)
-- -----------------------------------------------------------------------------
create table if not exists public.admin_users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  password_hash text not null,
  display_name text,
  role text not null default 'admin' check (role in ('admin', 'viewer')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists admin_users_email_lower_idx
  on public.admin_users (lower(email));

-- -----------------------------------------------------------------------------
-- 2. genres: Thể loại phim
-- -----------------------------------------------------------------------------
create table if not exists public.genres (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  description text,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists genres_sort_order_idx on public.genres (sort_order asc);

-- -----------------------------------------------------------------------------
-- 3. movies: Danh mục phim (tích hợp sẵn views & reactions JSONB)
-- -----------------------------------------------------------------------------
create table if not exists public.movies (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  title text not null,
  original_title text,
  synopsis text,
  year integer,
  country text default 'Trung Quốc',
  director text,
  "cast" text[] not null default '{}',
  poster_url text,
  backdrop_url text,
  trailer_url text,
  status text not null default 'draft' check (status in ('draft', 'published')),
  release_status text not null default 'upcoming' check (release_status in ('upcoming', 'airing', 'completed')),
  total_episodes integer,
  subtitle_label text check (subtitle_label in ('vietsub', 'thuyet_minh', 'raw')),
  is_featured boolean not null default false,
  sort_order integer not null default 0,
  views bigint not null default 0,
  reactions jsonb not null default '{"tuyet_pham":0,"dao_huu":0,"hong_tap":0,"cam_dong":0}'::jsonb,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Đảm bảo tương thích ngược nếu chạy trên DB cũ đã có bảng movies
alter table public.movies add column if not exists views bigint not null default 0;
alter table public.movies add column if not exists reactions jsonb not null default '{"tuyet_pham":0,"dao_huu":0,"hong_tap":0,"cam_dong":0}'::jsonb;

create index if not exists movies_status_updated_idx on public.movies (status, updated_at desc);
create index if not exists movies_status_created_idx on public.movies (status, created_at desc);
create index if not exists movies_status_year_idx on public.movies (status, year desc nulls last);
create index if not exists movies_status_sort_idx on public.movies (status, sort_order asc);
create index if not exists movies_sort_order_idx on public.movies (sort_order asc);
create index if not exists movies_release_status_idx on public.movies (status, release_status);
create index if not exists movies_featured_idx on public.movies (status, is_featured) where is_featured = true;

-- -----------------------------------------------------------------------------
-- 4. movie_genres: Liên kết nhiều-nhiều Phim - Thể loại
-- -----------------------------------------------------------------------------
create table if not exists public.movie_genres (
  movie_id uuid not null references public.movies (id) on delete cascade,
  genre_id uuid not null references public.genres (id) on delete cascade,
  primary key (movie_id, genre_id)
);

create index if not exists movie_genres_genre_idx on public.movie_genres (genre_id, movie_id);

-- -----------------------------------------------------------------------------
-- 5. episodes: Tập phim
-- -----------------------------------------------------------------------------
create table if not exists public.episodes (
  id uuid primary key default gen_random_uuid(),
  movie_id uuid not null references public.movies (id) on delete cascade,
  episode_number integer not null check (episode_number > 0),
  title text not null,
  slug text not null,
  release_date date,
  status text not null default 'draft' check (status in ('draft', 'published')),
  description text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint episodes_movie_number_unique unique (movie_id, episode_number),
  constraint episodes_movie_slug_unique unique (movie_id, slug)
);

create index if not exists episodes_movie_status_num_idx
  on public.episodes (movie_id, status, episode_number asc);
create index if not exists episodes_movie_num_idx
  on public.episodes (movie_id, episode_number asc);

-- -----------------------------------------------------------------------------
-- 6. video_sources: Nguồn phát video (YouTube / Facebook)
-- -----------------------------------------------------------------------------
create table if not exists public.video_sources (
  id uuid primary key default gen_random_uuid(),
  episode_id uuid not null references public.episodes (id) on delete cascade,
  provider text not null check (provider in ('youtube', 'facebook')),
  source_url text not null,
  label text not null default 'Nguồn chính',
  priority integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists video_sources_episode_priority_idx
  on public.video_sources (episode_id, priority asc);

-- -----------------------------------------------------------------------------
-- 7. schedule_events: Lịch phát sóng
-- -----------------------------------------------------------------------------
create table if not exists public.schedule_events (
  id uuid primary key default gen_random_uuid(),
  movie_id uuid not null references public.movies (id) on delete cascade,
  episode_id uuid references public.episodes (id) on delete set null,
  episode_number integer,
  scheduled_at timestamptz not null,
  status text not null default 'scheduled' check (status in ('scheduled', 'aired', 'postponed')),
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists schedule_events_scheduled_at_idx on public.schedule_events (scheduled_at asc);
create index if not exists schedule_events_status_time_idx on public.schedule_events (status, scheduled_at asc);
create index if not exists schedule_events_movie_idx on public.schedule_events (movie_id);

-- -----------------------------------------------------------------------------
-- 8. posts & post_movies: Bài viết & Tin tức
-- -----------------------------------------------------------------------------
create table if not exists public.posts (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  title text not null,
  excerpt text,
  content text not null default '',
  cover_image_url text,
  type text not null default 'movie_intro' check (type in ('weekly_schedule', 'movie_intro', 'announcement')),
  status text not null default 'draft' check (status in ('draft', 'published')),
  week_start date,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists posts_status_published_idx on public.posts (status, published_at desc nulls last);
create index if not exists posts_status_type_idx on public.posts (status, type, published_at desc nulls last);
create index if not exists posts_updated_idx on public.posts (updated_at desc);

create table if not exists public.post_movies (
  post_id uuid not null references public.posts (id) on delete cascade,
  movie_id uuid not null references public.movies (id) on delete cascade,
  primary key (post_id, movie_id)
);

create index if not exists post_movies_movie_idx on public.post_movies (movie_id);

-- -----------------------------------------------------------------------------
-- 9. site_settings: Cấu hình toàn trang (1 dòng duy nhất id = 1)
-- -----------------------------------------------------------------------------
create table if not exists public.site_settings (
  id integer primary key default 1 check (id = 1),
  site_name text not null default 'Ghiền Phim',
  site_description text,
  logo_url text,
  contact_email text,
  contact_note text,
  seo_title text,
  seo_description text,
  og_image_url text,
  featured_movie_id uuid references public.movies (id) on delete set null,
  updated_at timestamptz not null default now()
);

insert into public.site_settings (id, site_name)
values (1, 'Ghiền Phim')
on conflict (id) do nothing;

-- -----------------------------------------------------------------------------
-- 10. broken_reports: Báo lỗi tập phim từ người xem
-- -----------------------------------------------------------------------------
create table if not exists public.broken_reports (
  id uuid primary key default gen_random_uuid(),
  movie_id uuid not null references public.movies (id) on delete cascade,
  episode_id uuid not null references public.episodes (id) on delete cascade,
  movie_slug text not null,
  movie_title text not null,
  episode_slug text not null,
  episode_title text not null,
  server_label text,
  note text,
  status text not null default 'pending' check (status in ('pending', 'resolved')),
  created_at timestamptz not null default now()
);

create index if not exists broken_reports_status_created_idx
  on public.broken_reports (status, created_at desc);

-- -----------------------------------------------------------------------------
-- 11. Trigger tự cập nhật updated_at
-- -----------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array[
    'admin_users', 'genres', 'movies', 'episodes',
    'video_sources', 'schedule_events', 'posts'
  ]
  loop
    execute format('drop trigger if exists set_updated_at_%1$s on public.%1$s;', t);
    execute format(
      'create trigger set_updated_at_%1$s before update on public.%1$s
       for each row execute function public.set_updated_at();', t);
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- 12. Hàm nguyên tử tăng lượt xem & cảm xúc (1 câu lệnh, an toàn đồng thời)
-- -----------------------------------------------------------------------------
create or replace function public.increment_movie_view(target_movie_id uuid)
returns bigint
language sql
as $$
  update public.movies
  set views = coalesce(views, 0) + 1
  where id = target_movie_id
  returning views;
$$;

create or replace function public.increment_movie_reaction(target_movie_id uuid, reaction_key text)
returns jsonb
language sql
as $$
  update public.movies
  set reactions = jsonb_set(
    coalesce(reactions, '{"tuyet_pham":0,"dao_huu":0,"hong_tap":0,"cam_dong":0}'::jsonb),
    array[reaction_key],
    to_jsonb(coalesce((reactions ->> reaction_key)::bigint, 0) + 1),
    true
  )
  where id = target_movie_id
  returning reactions;
$$;
