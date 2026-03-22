/**
 * db.js — SQLite setup and all database operations
 *
 * Uses better-sqlite3 (synchronous) for simplicity.
 * DB_PATH should point to a Railway Volume mount (/data/health.db)
 * so data persists across deploys.
 */

import Database from 'better-sqlite3';
import { mkdirSync, existsSync } from 'fs';
import { dirname } from 'path';

const DB_PATH = process.env.DB_PATH || './data/health.db';

// Ensure the directory exists before opening the database
const dbDir = dirname(DB_PATH);
if (!existsSync(dbDir)) {
  mkdirSync(dbDir, { recursive: true });
}

const db = new Database(DB_PATH);

// Enable WAL mode for better concurrent read performance
db.pragma('journal_mode = WAL');

// ─── Schema ───────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS nutrition (
    date        TEXT PRIMARY KEY,   -- YYYY-MM-DD
    calories    REAL,
    protein_g   REAL,
    carbs_g     REAL,
    fat_g       REAL,
    fiber_g     REAL,
    updated_at  TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS body_weight (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    date        TEXT NOT NULL,      -- YYYY-MM-DD
    weight_lbs  REAL NOT NULL,
    timestamp   TEXT,               -- ISO 8601 timestamp of the actual measurement
    created_at  TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_body_weight_date ON body_weight(date);
`);

// ─── Operations ───────────────────────────────────────────────────────────────
export const dbOps = {

  /**
   * Insert or update nutrition totals for a given date.
   * Called by the /ingest endpoint when the iOS Shortcut fires.
   */
  upsertNutrition(date, { calories, protein_g, carbs_g, fat_g, fiber_g }) {
    db.prepare(`
      INSERT INTO nutrition (date, calories, protein_g, carbs_g, fat_g, fiber_g, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(date) DO UPDATE SET
        calories   = excluded.calories,
        protein_g  = excluded.protein_g,
        carbs_g    = excluded.carbs_g,
        fat_g      = excluded.fat_g,
        fiber_g    = excluded.fiber_g,
        updated_at = CURRENT_TIMESTAMP
    `).run(date, calories ?? null, protein_g ?? null, carbs_g ?? null, fat_g ?? null, fiber_g ?? null);
  },

  /**
   * Insert or update body weight for a given date.
   * If multiple weigh-ins occur in a day, keeps the most recent.
   */
  upsertBodyWeight(date, { weight_lbs, timestamp }) {
    const existing = db.prepare('SELECT id FROM body_weight WHERE date = ?').get(date);
    if (existing) {
      db.prepare('UPDATE body_weight SET weight_lbs = ?, timestamp = ? WHERE id = ?')
        .run(weight_lbs, timestamp ?? null, existing.id);
    } else {
      db.prepare('INSERT INTO body_weight (date, weight_lbs, timestamp) VALUES (?, ?, ?)')
        .run(date, weight_lbs, timestamp ?? null);
    }
  },

  /** Get nutrition totals for a specific date. Returns null if no data. */
  getNutrition(date) {
    return db.prepare('SELECT * FROM nutrition WHERE date = ?').get(date) ?? null;
  },

  /** Get body weight for a specific date. Returns null if no data. */
  getBodyWeight(date) {
    return db.prepare(
      'SELECT * FROM body_weight WHERE date = ? ORDER BY created_at DESC LIMIT 1'
    ).get(date) ?? null;
  },

  /** Get the most recent body weight reading across all dates. */
  getLatestBodyWeight() {
    return db.prepare(
      'SELECT * FROM body_weight ORDER BY date DESC, created_at DESC LIMIT 1'
    ).get() ?? null;
  },

  /** Get all nutrition rows between two dates (inclusive), ordered ascending. */
  getNutritionRange(startDate, endDate) {
    return db.prepare(
      'SELECT * FROM nutrition WHERE date BETWEEN ? AND ? ORDER BY date ASC'
    ).all(startDate, endDate);
  },

  /** Get the date of the most recent successful ingest — useful for staleness checks. */
  getLastIngestDate() {
    const row = db.prepare(
      'SELECT date FROM nutrition ORDER BY updated_at DESC LIMIT 1'
    ).get();
    return row?.date ?? null;
  },
};
