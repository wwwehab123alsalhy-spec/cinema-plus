'use strict';

const crypto = require('crypto');
const { loadDB, saveDB } = require('./store');

const SESSION_COOKIE = 'cinemaplus_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), s, 64).toString('hex');
  return `${s}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, origHash] = stored.split(':');
  const testHash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  const a = Buffer.from(origHash, 'hex');
  const b = Buffer.from(testHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  header.split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(val);
  });
  return cookies;
}

function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE] || null;
}

function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    avatarColor: user.avatarColor,
    createdAt: user.createdAt,
    favorites: user.favorites || [],
    progress: user.progress || {},
    ratings: user.ratings || {},
    downloadsMeta: user.downloadsMeta || []
  };
}

function getAuthenticatedUser(req) {
  const token = extractToken(req);
  if (!token) return null;
  const db = loadDB();
  const session = db.sessions[token];
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    delete db.sessions[token];
    saveDB();
    return null;
  }
  const user = db.users.find(u => u.id === session.userId);
  return user || null;
}

function createSession(userId) {
  const db = loadDB();
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = {
    userId,
    createdAt: Date.now(),
    expiresAt: Date.now() + SESSION_TTL_MS
  };
  saveDB();
  return token;
}

function destroySession(req) {
  const token = extractToken(req);
  if (!token) return;
  const db = loadDB();
  if (db.sessions[token]) {
    delete db.sessions[token];
    saveDB();
  }
}

function cookieHeader(token, clear = false) {
  if (clear) {
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

module.exports = {
  hashPassword,
  verifyPassword,
  sanitizeUser,
  getAuthenticatedUser,
  createSession,
  destroySession,
  cookieHeader
};
