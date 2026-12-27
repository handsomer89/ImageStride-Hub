-- Apply after schema.sql. All catalog data is public. No installation IDs
-- or activity records are copied to the ranking tables.
CREATE TABLE IF NOT EXISTS rank_catalog (
  kind TEXT PRIMARY KEY CHECK (kind IN ('preset', 'workflow')),
  catalog TEXT NOT NULL,
  total INTEGER NOT NULL CHECK (total BETWEEN 0 AND 10000)
) WITHOUT ROWID;

-- Staging is keyed by directory position, so a refresh reuses up to 10,000
-- slots per kind. Partial imports cannot change the currently served pages.
CREATE TABLE IF NOT EXISTS rank_stage (
  kind TEXT NOT NULL CHECK (kind IN ('preset', 'workflow')),
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 9999),
  catalog TEXT NOT NULL,
  item TEXT NOT NULL,
  entry TEXT NOT NULL CHECK (json_valid(entry)),
  PRIMARY KEY (kind, position)
) WITHOUT ROWID;

-- Keep rowids here so SQLite defers fetching the public entry and counters
-- until its position passes the bitmap predicate on the ranking index.
CREATE TABLE IF NOT EXISTS rank_items (
  kind TEXT NOT NULL,
  item TEXT NOT NULL,
  catalog TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 9999),
  entry TEXT NOT NULL,
  downloads INTEGER NOT NULL,
  likes INTEGER NOT NULL,
  ratingCount INTEGER NOT NULL,
  ratingSum INTEGER NOT NULL,
  -- Ascending signed scores turn descending score and ascending position
  -- into a single index range. Unrated entries sort after all rated ones.
  download_key INTEGER GENERATED ALWAYS AS (-downloads) STORED,
  like_key INTEGER GENERATED ALWAYS AS (-likes) STORED,
  rating_key REAL GENERATED ALWAYS AS
    (CASE WHEN ratingCount = 0 THEN 1.0 ELSE -1.0 * ratingSum / ratingCount END) STORED,
  PRIMARY KEY (kind, item)
);

CREATE INDEX IF NOT EXISTS rank_downloads ON rank_items (kind, catalog, download_key, position);
CREATE INDEX IF NOT EXISTS rank_likes ON rank_items (kind, catalog, like_key, position);
CREATE INDEX IF NOT EXISTS rank_rating ON rank_items (kind, catalog, rating_key, position);

INSERT INTO rank_catalog(kind, catalog, total)
VALUES ('preset', '', 0), ('workflow', '', 0)
ON CONFLICT (kind) DO NOTHING;

-- One UPDATE publishes a kind, including the initial totals backfill. This
-- reads totals as of the switch, even when a vote arrived during staging.
-- Inactive versions remain outside the current catalog index prefix.
CREATE TRIGGER IF NOT EXISTS rank_publish AFTER UPDATE OF catalog, total ON rank_catalog
BEGIN
  SELECT RAISE(ABORT, 'Incomplete ranking seed')
  WHERE (SELECT COUNT(DISTINCT item) FROM rank_stage
         WHERE kind = NEW.kind AND catalog = NEW.catalog AND position < NEW.total) <> NEW.total;
  INSERT INTO rank_items(kind, item, catalog, position, entry, downloads, likes, ratingCount, ratingSum)
    SELECT s.kind, s.item, s.catalog, s.position, s.entry,
           coalesce(t.downloads, 0), coalesce(t.likes, 0),
           coalesce(t.ratingCount, 0), coalesce(t.ratingSum, 0)
    FROM rank_stage s LEFT JOIN totals t ON t.kind = s.kind AND t.item = s.item
    WHERE s.kind = NEW.kind AND s.catalog = NEW.catalog AND s.position < NEW.total
    ON CONFLICT (kind, item) DO UPDATE SET
      catalog = excluded.catalog, position = excluded.position, entry = excluded.entry,
      downloads = excluded.downloads, likes = excluded.likes,
      ratingCount = excluded.ratingCount, ratingSum = excluded.ratingSum
    WHERE rank_items.catalog <> excluded.catalog OR rank_items.position <> excluded.position
       OR rank_items.entry <> excluded.entry OR rank_items.downloads <> excluded.downloads
       OR rank_items.likes <> excluded.likes OR rank_items.ratingCount <> excluded.ratingCount
       OR rank_items.ratingSum <> excluded.ratingSum;
END;

-- The existing count_first and count_change triggers update totals. Each
-- corresponding aggregate touches at most one current ranking row.
CREATE TRIGGER IF NOT EXISTS rank_first AFTER INSERT ON totals
BEGIN
  UPDATE rank_items
     SET downloads = NEW.downloads, likes = NEW.likes,
         ratingCount = NEW.ratingCount, ratingSum = NEW.ratingSum
   WHERE kind = NEW.kind AND item = NEW.item
     AND catalog = (SELECT catalog FROM rank_catalog WHERE kind = NEW.kind);
END;

CREATE TRIGGER IF NOT EXISTS rank_change AFTER UPDATE OF downloads, likes, ratingCount, ratingSum ON totals
BEGIN
  UPDATE rank_items
     SET downloads = NEW.downloads, likes = NEW.likes,
         ratingCount = NEW.ratingCount, ratingSum = NEW.ratingSum
   WHERE kind = NEW.kind AND item = NEW.item
     AND catalog = (SELECT catalog FROM rank_catalog WHERE kind = NEW.kind);
END;
