-- Jobs whose ending the agent missed (it was off, or lost the printer) end as 'unknown' instead of
-- 'cancelled', and their queue item waits in 'review' for an operator instead of failing.
--
-- SQLite can't change a CHECK constraint, so both tables are rebuilt. D1 always enforces foreign keys:
-- dropping jobs cascades into job_filaments and job_parts, so their rows are kept aside and put back, and
-- queue_items (which references jobs without a cascade) is dropped before jobs and rebuilt after it.
PRAGMA defer_foreign_keys = true;

CREATE TABLE keep_job_filaments AS SELECT * FROM job_filaments;
CREATE TABLE keep_job_parts AS SELECT * FROM job_parts;
CREATE TABLE keep_queue_items AS SELECT * FROM queue_items;
DROP TABLE queue_items;

CREATE TABLE jobs_new (
  id TEXT PRIMARY KEY,
  printer_serial TEXT NOT NULL REFERENCES printers(serial),
  source TEXT NOT NULL DEFAULT 'mqtt' CHECK (source IN ('mqtt', 'cloud')),
  task_id TEXT,
  subtask_id TEXT,
  cloud_task_id TEXT UNIQUE,
  name TEXT NOT NULL,
  gcode_file TEXT,
  plate_index INTEGER,
  status TEXT NOT NULL CHECK (status IN ('printing', 'finished', 'failed', 'cancelled', 'unknown')),
  started_at INTEGER NOT NULL,
  -- For an 'unknown' ending: when the job was last seen running.
  ended_at INTEGER,
  duration_s INTEGER,
  progress_at_end REAL,
  layer_at_end INTEGER,
  total_layers INTEGER,
  -- Slicer estimate for the whole plate.
  est_weight_g REAL,
  est_length_m REAL,
  est_time_s INTEGER,
  -- Estimated grams actually consumed (less than est_weight_g for stopped jobs).
  actual_weight_g REAL,
  waste_g REAL,
  attribution TEXT CHECK (attribution IN ('gcode', 'even', 'none')),
  file_md5 TEXT,
  file_name TEXT,
  printer_model_id TEXT,
  thumb_key TEXT,
  -- JSON array: cumulative extrusion fraction at the end of each layer.
  layer_curve TEXT,
  error_code INTEGER,
  -- JSON array of identify_ids skipped during the print.
  skipped_objects TEXT,
  -- JSON: AMS trays at job start.
  ams_snapshot TEXT,
  queue_item_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- Set once a finished job's pieces were added to the automatic label tallies (see 0008).
  labels_counted TEXT
);
INSERT INTO jobs_new SELECT * FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_new RENAME TO jobs;
CREATE INDEX jobs_started ON jobs (started_at DESC, id DESC);
CREATE INDEX jobs_printer ON jobs (printer_serial, started_at DESC);
CREATE INDEX jobs_status ON jobs (status, started_at DESC);
CREATE INDEX jobs_task ON jobs (printer_serial, task_id);
CREATE INDEX jobs_queue_item ON jobs (queue_item_id);

INSERT INTO job_filaments SELECT * FROM keep_job_filaments;
INSERT INTO job_parts SELECT * FROM keep_job_parts;

CREATE TABLE queue_items (
  id TEXT PRIMARY KEY,
  file_md5 TEXT NOT NULL REFERENCES files(md5),
  plate_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  -- Number of times the plate should be printed; a finished run below this count re-queues the item.
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  completed INTEGER NOT NULL DEFAULT 0,
  -- Higher runs first.
  priority INTEGER NOT NULL DEFAULT 0,
  -- 'review': the agent missed how the run's job ended, so an operator confirms whether it printed.
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'assigned', 'dispatched', 'printing', 'review', 'done', 'failed', 'cancelled')),
  assigned_printer TEXT REFERENCES printers(serial),
  -- The job of the current (or last) run, linked when the printer reports it started.
  job_id TEXT REFERENCES jobs(id),
  dispatched_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO queue_items SELECT * FROM keep_queue_items;
CREATE INDEX queue_items_status ON queue_items (status, priority DESC, created_at);
CREATE INDEX queue_items_dispatched ON queue_items (assigned_printer, status);
CREATE INDEX queue_items_job ON queue_items (job_id);

DROP TABLE keep_job_filaments;
DROP TABLE keep_job_parts;
DROP TABLE keep_queue_items;
