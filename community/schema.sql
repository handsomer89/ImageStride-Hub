-- One installation per resource version. Only a SHA-256 digest identifies it.
CREATE TABLE IF NOT EXISTS activity (
  kind TEXT NOT NULL CHECK (kind IN ('preset', 'workflow')),
  item TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (length(actor) = 64 AND actor NOT GLOB '*[^0-9a-f]*'),
  downloaded INTEGER NOT NULL DEFAULT 0 CHECK (downloaded IN (0, 1)),
  liked INTEGER NOT NULL DEFAULT 0 CHECK (liked IN (0, 1)),
  rating INTEGER NOT NULL DEFAULT 0 CHECK (typeof(rating) = 'integer' AND rating BETWEEN 0 AND 5),
  PRIMARY KEY (kind, item, actor)
) WITHOUT ROWID;

-- Listing a category reads one row per item, not every installation's history.
CREATE TABLE IF NOT EXISTS totals (
  kind TEXT NOT NULL,
  item TEXT NOT NULL,
  downloads INTEGER NOT NULL,
  likes INTEGER NOT NULL,
  ratingCount INTEGER NOT NULL,
  ratingSum INTEGER NOT NULL,
  PRIMARY KEY (kind, item)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS count_first AFTER INSERT ON activity BEGIN
  INSERT INTO totals (kind, item, downloads, likes, ratingCount, ratingSum)
  VALUES (NEW.kind, NEW.item, NEW.downloaded, NEW.liked, NEW.rating > 0, NEW.rating)
  ON CONFLICT (kind, item) DO UPDATE SET
    downloads = downloads + excluded.downloads,
    likes = likes + excluded.likes,
    ratingCount = ratingCount + excluded.ratingCount,
    ratingSum = ratingSum + excluded.ratingSum;
END;

CREATE TRIGGER IF NOT EXISTS count_change AFTER UPDATE ON activity BEGIN
  UPDATE totals SET
    downloads = downloads + NEW.downloaded - OLD.downloaded,
    likes = likes + NEW.liked - OLD.liked,
    ratingCount = ratingCount + (NEW.rating > 0) - (OLD.rating > 0),
    ratingSum = ratingSum + NEW.rating - OLD.rating
  WHERE kind = NEW.kind AND item = NEW.item;
  DELETE FROM activity
  WHERE kind = NEW.kind AND item = NEW.item AND actor = NEW.actor
    AND downloaded = 0 AND liked = 0 AND rating = 0;
END;
