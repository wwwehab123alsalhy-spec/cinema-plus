'use strict';

const fs = require('fs');
const path = require('path');
const { INITIAL_MOVIES, WEEKLY_DROP_QUEUE } = require('./seed');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function defaultState() {
  const now = new Date();
  const next = new Date(now.getTime() + SEVEN_DAYS_MS);
  return {
    users: [],
    sessions: {},
    movies: INITIAL_MOVIES.map(m => ({ ...m })),
    weeklyQueue: WEEKLY_DROP_QUEUE.map(m => ({ ...m })),
    updater: {
      enabled: true,
      intervalDays: 7,
      weekNumber: 1,
      lastUpdated: now.toISOString(),
      nextUpdate: next.toISOString(),
      tmdbApiKey: '',
      log: [
        {
          at: now.toISOString(),
          source: 'catalog-seed',
          addedCount: INITIAL_MOVIES.length,
          message: 'تم تجهيز المكتبة الأساسية (أفلام حديثة وكلاسيكية) وتفعيل الجدولة الأسبوعية.'
        }
      ]
    }
  };
}

let cache = null;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadDB() {
  if (cache) return cache;
  ensureDir();
  if (fs.existsSync(DB_PATH)) {
    try {
      const raw = fs.readFileSync(DB_PATH, 'utf8');
      cache = JSON.parse(raw);
      return cache;
    } catch (err) {
      console.error('Failed to parse db.json, resetting:', err.message);
    }
  }
  cache = defaultState();
  saveDB();
  return cache;
}

function saveDB() {
  ensureDir();
  const tmp = DB_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8');
  fs.renameSync(tmp, DB_PATH);
}

module.exports = { loadDB, saveDB, SEVEN_DAYS_MS };
