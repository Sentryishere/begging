'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const BOT_LIMIT = 6;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const CHALLENGE_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const BOT_NAMES = ['Bizabafo079', 'huntsober', 'block310y', 'BaneCore200595', 'crimzondolphinBear96', 'ChilldolphinTTTV'];
const WORDS = 'amber anchor apple arrow badge basil beach birch blaze bloom brook cabin candle cedar cloud clover comet coral crane daisy delta ember falcon fern flint forest frost garnet glacier harbor hazel indigo ivory jade jungle kayak lagoon lantern lemon lotus maple marble meadow mint nectar oasis olive onyx orchid otter pearl pepper pine plume quartz raven river saffron sparrow tiger velvet willow zephyr walnut thistle'.split(' ');

const randomId = (bytes = 16) => crypto.randomBytes(bytes).toString('hex');
const tokenHash = token => crypto.createHash('sha256').update(token).digest('hex');
const normalizedPhrase = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const json = value => JSON.stringify(value);

function chooseTaxItems(items) {
  const potValue = items.reduce((total, item) => total + item.v, 0);
  if (!potValue || !items.length) return [];
  const lower = Math.floor((potValue * 14 + 99) / 100);
  const target = potValue * 0.15;
  const upper = Math.floor(potValue * 17 / 100);
  const states = new Map([[0, []]]);
  for (const item of items) {
    const additions = [];
    for (const [value, selected] of states) {
      const next = value + item.v;
      if (next <= upper) additions.push([next, selected.concat(item)]);
    }
    for (const [value, selected] of additions) {
      const previous = states.get(value);
      if (!previous || selected.length < previous.length) states.set(value, selected);
    }
    if (states.size > 50000) {
      const keep = [...states.entries()]
        .sort((a, b) => Math.abs(a[0] - target) - Math.abs(b[0] - target) || a[1].length - b[1].length)
        .slice(0, 50000);
      states.clear();
      for (const [value, selected] of keep) states.set(value, selected);
    }
  }
  const selectRange = (min, max) => [...states.entries()]
    .filter(([value]) => value >= min && value <= max)
    .sort((a, b) => Math.abs(a[0] - target) - Math.abs(b[0] - target) || a[1].length - b[1].length)[0];
  const selected = selectRange(lower, Math.floor(target)) || selectRange(Math.floor(target) + 1, upper);
  return selected ? selected[1] : [];
}

function createBackend(options = {}) {
  const root = __dirname;
  const dataDir = options.dataDir || path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(options.dbPath || path.join(dataDir, 'sabflip.sqlite3'));
  const ownerId = String(options.ownerId === undefined ? process.env.OWNER_ROBLOX_ID || '' : options.ownerId);
  const publicOrigin = options.publicOrigin === undefined ? process.env.PUBLIC_ORIGIN || '' : options.publicOrigin;
  const webhookUrl = options.webhookUrl === undefined ? process.env.HOUSE_BOT_WEBHOOK_URL || '' : options.webhookUrl;
  const requestFetch = options.fetch || globalThis.fetch;
  const rateLimits = new Map();
  let houseBotProfiles = BOT_NAMES.map((name, index) => ({
    id: `housebot_${index + 1}`, name, display: name, av: '', isBot: true, isHouseBot: true
  }));
  let houseBotProfilesReady = false;

  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL, display_name TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS challenges (
      user_id TEXT PRIMARY KEY, phrase_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS inventory (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, item_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS inventory_owner ON inventory(owner_id);
    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, owner_json TEXT NOT NULL, side TEXT NOT NULL,
      items_json TEXT NOT NULL, max_items INTEGER NOT NULL DEFAULT 0, seed TEXT NOT NULL, commitment TEXT NOT NULL,
      created_at INTEGER NOT NULL, joiner_id TEXT, joiner_json TEXT, joiner_items_json TEXT,
      result_json TEXT, finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS matches_open ON matches(finished_at, joiner_id, created_at);
    CREATE TABLE IF NOT EXISTS house_inventory (id TEXT PRIMARY KEY, item_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS house_ledger (
      id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, kind TEXT NOT NULL, reference_id TEXT NOT NULL,
      item_json TEXT NOT NULL, note TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS house_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1), enabled INTEGER NOT NULL DEFAULT 0, bot_count INTEGER NOT NULL DEFAULT 0,
      duration_minutes INTEGER NOT NULL DEFAULT 60, started_at INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS giveaways (
      id TEXT PRIMARY KEY, host_id TEXT NOT NULL, host_json TEXT NOT NULL, prize_json TEXT NOT NULL,
      created_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active', winner_json TEXT
    );
    CREATE TABLE IF NOT EXISTS giveaway_entries (
      giveaway_id TEXT NOT NULL REFERENCES giveaways(id) ON DELETE CASCADE, user_id TEXT NOT NULL,
      user_json TEXT NOT NULL, PRIMARY KEY(giveaway_id, user_id)
    );
    INSERT OR IGNORE INTO house_settings(id) VALUES(1);
  `);

  let catalog = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, 'data', 'items.json'), 'utf8'));
    if (Array.isArray(parsed)) catalog = parsed
      .filter(item => item && typeof item.name === 'string' && Number.isSafeInteger(Number(item.value)) && Number(item.value) > 0)
      .map(item => ({ n: item.name.slice(0, 80), v: Number(item.value), r: String(item.rarity || 'Common'), img: /^https:\/\//i.test(String(item.image || '')) ? String(item.image) : '' }));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.warn('Item catalog data/items.json was not found; house and deposits will stay unavailable until it is added.');
  }

  const statement = sql => db.prepare(sql);
  const userById = statement('SELECT id, username, display_name, avatar FROM users WHERE id = ?');
  const verifiedUsers = statement('SELECT id, username, display_name FROM users ORDER BY username COLLATE NOCASE LIMIT 500');
  const inventoryByOwner = statement('SELECT id, item_json FROM inventory WHERE owner_id = ? ORDER BY rowid');
  const houseItems = statement('SELECT id, item_json FROM house_inventory ORDER BY rowid');
  const sessionByHash = statement('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?');
  const settingsRead = statement('SELECT enabled, bot_count, duration_minutes, started_at, expires_at FROM house_settings WHERE id = 1');
  const begin = () => db.exec('BEGIN IMMEDIATE');
  const commit = () => db.exec('COMMIT');
  const rollback = () => db.exec('ROLLBACK');
  const inTransaction = fn => {
    begin();
    try { const result = fn(); commit(); return result; }
    catch (error) { rollback(); throw error; }
  };
  const profile = id => {
    const row = userById.get(String(id));
    if (!row) return null;
    return { id: row.id, name: row.username, display: row.display_name, av: row.avatar, isOwner: !!ownerId && row.id === ownerId };
  };
  const loadInventory = id => inventoryByOwner.all(String(id)).map(row => ({ id: row.id, ...JSON.parse(row.item_json) }));
  const loadHouseInventory = () => houseItems.all().map(row => ({ id: row.id, ...JSON.parse(row.item_json) }));
  const houseSettings = () => settingsRead.get();
  const insertInventoryItem = (owner, item) => statement('INSERT INTO inventory(id, owner_id, item_json) VALUES(?, ?, ?)').run(item.id || randomId(8), String(owner), json({ n: item.n, v: item.v, r: item.r, img: item.img }));
  const addHouseItem = (item, kind, reference, note) => {
    const id = item.id || randomId(8);
    const stored = { n: item.n, v: item.v, r: item.r, img: item.img };
    statement('INSERT INTO house_inventory(id, item_json) VALUES(?, ?)').run(id, json(stored));
    statement('INSERT INTO house_ledger(id, created_at, kind, reference_id, item_json, note) VALUES(?, ?, ?, ?, ?, ?)')
      .run(randomId(12), Date.now(), kind, reference, json({ id, ...stored }), note);
  };

  function setCookie(response, token, maxAge) {
    const parts = [`sabflip_session=${token}`, 'HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${maxAge}`];
    if (publicOrigin.startsWith('https://') || process.env.NODE_ENV === 'production') parts.push('Secure');
    response.setHeader('Set-Cookie', parts.join('; '));
  }
  function clearCookie(response) {
    const parts = ['sabflip_session=', 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
    if (publicOrigin.startsWith('https://') || process.env.NODE_ENV === 'production') parts.push('Secure');
    response.setHeader('Set-Cookie', parts.join('; '));
  }
  function requestUser(request) {
    const match = String(request.headers.cookie || '').match(/(?:^|;\s*)sabflip_session=([a-f0-9]{64})(?:;|$)/);
    if (!match) return null;
    const session = sessionByHash.get(tokenHash(match[1]));
    if (!session || session.expires_at <= Date.now()) return null;
    return profile(session.user_id);
  }
  function ensureSameOrigin(request) {
    const origin = request.headers.origin;
    if (!origin) throw httpError(403, 'Missing request origin.');
    let expected = publicOrigin;
    if (!expected) {
      const host = String(request.headers.host || '');
      if (!/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)) throw httpError(403, 'Invalid request host.');
      expected = `${request.socket.encrypted ? 'https' : 'http'}://${host}`;
    }
    if (origin !== expected) throw httpError(403, 'Cross-origin request rejected.');
  }
  function rateLimit(request, route, limit, windowMs) {
    const key = `${request.socket.remoteAddress || 'unknown'}:${route}`;
    const now = Date.now();
    const current = rateLimits.get(key);
    if (!current || current.resetAt <= now) rateLimits.set(key, { count: 1, resetAt: now + windowMs });
    else if (current.count >= limit) throw httpError(429, 'Too many requests. Wait a little and try again.');
    else current.count++;
    if (rateLimits.size > 10000) {
      for (const [entry, value] of rateLimits) if (value.resetAt <= now) rateLimits.delete(entry);
      while (rateLimits.size > 10000) rateLimits.delete(rateLimits.keys().next().value);
    }
  }
  function requireUser(request) {
    const user = requestUser(request);
    if (!user) throw httpError(401, 'Please log in again.');
    return user;
  }
  function requireOwner(request) {
    const user = requireUser(request);
    if (!user.isOwner) throw httpError(403, 'This page is available only to the verified owner.');
    return user;
  }
  function requireOwnerConfigured() {
    if (!/^\d+$/.test(ownerId)) throw httpError(503, 'Set OWNER_ROBLOX_ID to enable owner-only house controls.');
  }
  function getUserItems(userId, ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some(id => typeof id !== 'string' || id.length > 40)) {
      throw httpError(400, 'Choose between 1 and 50 inventory items.');
    }
    const unique = [...new Set(ids)];
    if (unique.length !== ids.length) throw httpError(400, 'An item can only be selected once.');
    const rows = inventoryByOwner.all(String(userId));
    const map = new Map(rows.map(row => [row.id, { id: row.id, ...JSON.parse(row.item_json) }]));
    const items = unique.map(id => map.get(id));
    if (items.some(item => !item)) throw httpError(409, 'One or more selected items are no longer in your inventory.');
    return items;
  }
  function removeItems(owner, items) {
    const del = statement('DELETE FROM inventory WHERE owner_id = ? AND id = ?');
    for (const item of items) {
      const result = del.run(String(owner), item.id);
      if (Number(result.changes) !== 1) throw httpError(409, 'Inventory changed; refresh and try again.');
    }
  }
  function removeHouseItems(items) {
    const del = statement('DELETE FROM house_inventory WHERE id = ?');
    for (const item of items) {
      if (Number(del.run(item.id).changes) !== 1) throw httpError(409, 'House balance changed; try again.');
    }
  }
  function matchesForState() {
    return statement('SELECT id, owner_json, side, items_json, max_items, commitment, created_at FROM matches WHERE finished_at IS NULL ORDER BY created_at DESC LIMIT 100')
      .all().map(row => ({ id: row.id, owner: JSON.parse(row.owner_json), side: row.side, items: JSON.parse(row.items_json), max: row.max_items, hash: row.commitment, t: row.created_at }));
  }
  function presentResult(result, userId, finishedAt) {
    const houseBotIdentity = user => {
      if (!user || !String(user.id || '').startsWith('housebot_')) return user;
      return { ...user, ...(houseBotProfiles.find(profile => profile.id === String(user.id)) || {}) };
    };
    const owner = houseBotIdentity(result.owner), joiner = houseBotIdentity(result.joiner);
    const winner = houseBotIdentity(result.winner);
    const mineOwner = String(owner.id) === String(userId);
    const won = String(winner.id) === String(userId);
    const stake = (mineOwner ? result.oi : result.ji).reduce((total, item) => total + item.v, 0);
    const payout = result.payoutItems.reduce((total, item) => total + item.v, 0);
    return {
      ...result, owner, joiner, winner, o: owner, j: joiner, win: won, net: won ? payout - stake : -stake,
      finishedAt, removeAt: finishedAt + 10000
    };
  }
  function resultsForUser(userId) {
    return statement('SELECT id, result_json, finished_at FROM matches WHERE finished_at IS NOT NULL AND (owner_id = ? OR joiner_id = ?) ORDER BY finished_at DESC LIMIT 200')
      .all(String(userId), String(userId)).map(row => presentResult(JSON.parse(row.result_json), userId, row.finished_at));
  }
  function stateFor(user) {
    const now = Date.now();
    const history = resultsForUser(user.id);
    const gamesLastDay = Number(statement('SELECT COUNT(*) AS count FROM matches WHERE finished_at > ? AND (owner_id = ? OR joiner_id = ?)').get(now - 86400000, String(user.id), String(user.id)).count);
    const giveaways = statement("SELECT id, host_json, prize_json, created_at, ends_at, status, winner_json FROM giveaways WHERE status = 'active' ORDER BY ends_at").all()
      .map(row => ({
        id: row.id, host: JSON.parse(row.host_json), prize: JSON.parse(row.prize_json),
        createdAt: row.created_at, endsAt: row.ends_at, status: row.status,
        entries: statement('SELECT user_id AS id, user_json FROM giveaway_entries WHERE giveaway_id = ?').all(row.id)
          .map(entry => ({ ...JSON.parse(entry.user_json), id: entry.id }))
      }));
    return {
      user, inventory: loadInventory(user.id), matches: matchesForState(),
      history, recent: statement('SELECT id, result_json, finished_at FROM matches WHERE finished_at > ? ORDER BY finished_at DESC')
        .all(now - 10000).map(row => presentResult(JSON.parse(row.result_json), user.id, row.finished_at)),
      catalog: catalog.map(item => ({ ...item })), giveaways, gamesLastDay,
      houseBots: { feePercent: 15, feeMinPercent: 14, feeMaxPercent: 17, enabled: !!houseSettings().enabled }
    };
  }
  function publicMatch(row) {
    return { id: row.id, owner: JSON.parse(row.owner_json), side: row.side, items: JSON.parse(row.items_json), max: row.max_items, hash: row.commitment, t: row.created_at };
  }
  function chooseBotItems(target, items, maxItems) {
    const lo = Math.floor(target * 0.9), hi = Math.ceil(target * 1.1);
    const pool = items.slice().sort(() => Math.random() - 0.5);
    let best = null, bestDelta = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 160; attempt++) {
      const ordered = pool.slice().sort(() => Math.random() - 0.5);
      const selected = [];
      let total = 0;
      for (const item of ordered) {
        if (selected.length >= maxItems || total + item.v > hi) continue;
        if (Math.abs(total + item.v - target) < Math.abs(total - target)) {
          selected.push(item);
          total += item.v;
        }
        if (total >= lo) break;
      }
      if (total >= lo && total <= hi && Math.abs(total - target) < bestDelta) {
        best = selected;
        bestDelta = Math.abs(total - target);
      }
    }
    return best || [];
  }
  function resultFor(match, owner, joiner, ownerItems, joinerItems, seed, winningSide) {
    const isHouse = String(joiner.id).startsWith('housebot_');
    const allItems = ownerItems.concat(joinerItems);
    const taxedItems = isHouse ? chooseTaxItems(allItems) : [];
    const taxedIds = new Set(taxedItems.map(item => item.id));
    const winner = winningSide === match.side ? owner : joiner;
    const received = allItems.filter(item => !taxedIds.has(item.id));
    const feeValue = taxedItems.reduce((total, item) => total + item.v, 0);
    return {
      id: match.id, owner, joiner, os: match.side, oi: ownerItems, ji: joinerItems,
      side: winningSide, winner, hash: match.commitment, seed, cseed: joiner.id,
      t: match.created_at, v: allItems.reduce((total, item) => total + item.v, 0),
      taxedItems, feeValue, feePercent: allItems.length ? Math.round(feeValue / allItems.reduce((total, item) => total + item.v, 0) * 10000) / 100 : 0,
      payoutItems: received, houseMatch: isHouse
    };
  }
  function settleMatch(match, owner, joiner, ownerItems, joinerItems, fromHouse) {
    const winningSide = parseInt(crypto.createHash('sha256').update(`${match.seed}:${joiner.id}:${match.id}`).digest('hex').slice(0, 8), 16) % 2 === 0 ? 'H' : 'T';
    const record = resultFor(match, owner, joiner, ownerItems, joinerItems, match.seed, winningSide);
    const winnerIsHouse = String(record.winner.id).startsWith('housebot_');
    const isHouse = String(joiner.id).startsWith('housebot_');
    const allItems = ownerItems.concat(joinerItems);
    const taxedIds = new Set(record.taxedItems.map(item => item.id));
    const winnings = allItems.filter(item => !taxedIds.has(item.id));
    if (winnerIsHouse) {
      for (const item of winnings) addHouseItem(item, 'house-win', match.id, 'House bot winnings added to house funds.');
    } else {
      for (const item of winnings) insertInventoryItem(record.winner.id, item);
    }
    for (const item of record.taxedItems) addHouseItem(item, 'tax', match.id, 'Disclosed 15% house-bot fee.');
    const finishedAt = Date.now();
    const store = statement('UPDATE matches SET joiner_id = ?, joiner_json = ?, joiner_items_json = ?, result_json = ?, finished_at = ? WHERE id = ? AND finished_at IS NULL');
    if (Number(store.run(String(joiner.id), json(joiner), json(joinerItems), json(record), finishedAt, match.id).changes) !== 1) {
      throw httpError(409, 'That flip has already been settled.');
    }
    return { ...record, finishedAt };
  }
  function startMatch(matchId, user, selectedIds) {
    return inTransaction(() => {
      const row = statement('SELECT * FROM matches WHERE id = ?').get(String(matchId));
      if (!row || row.finished_at || row.joiner_id) throw httpError(409, 'That flip is no longer available.');
      if (row.owner_id === String(user.id)) throw httpError(400, 'You cannot join your own flip.');
      const ownerItems = JSON.parse(row.items_json);
      const joinerItems = getUserItems(user.id, selectedIds);
      const ownerValue = ownerItems.reduce((total, item) => total + item.v, 0);
      const joinerValue = joinerItems.reduce((total, item) => total + item.v, 0);
      if (joinerValue < Math.floor(ownerValue * 0.9) || joinerValue > Math.ceil(ownerValue * 1.1)) throw httpError(400, 'Your selected items are outside the allowed value range.');
      if (row.max_items && joinerItems.length > row.max_items) throw httpError(400, 'Your selection exceeds this flip’s item limit.');
      removeItems(user.id, joinerItems);
      const owner = JSON.parse(row.owner_json);
      const joined = { ...row, commitment: row.commitment, seed: row.seed, created_at: row.created_at, side: row.side };
      return settleMatch(joined, owner, { id: String(user.id), name: user.name, display: user.display, av: user.av }, ownerItems, joinerItems, false);
    });
  }
  function autoJoinHouseBots() {
    const settings = houseSettings();
    if (!settings.enabled || settings.expires_at <= Date.now() || settings.bot_count < 1) return;
    if (!houseBotProfilesReady) return;
    const availableHouse = loadHouseInventory();
    if (!availableHouse.length) return;
    const open = statement('SELECT * FROM matches WHERE finished_at IS NULL AND joiner_id IS NULL ORDER BY created_at ASC LIMIT 20').all();
    for (const row of open) {
      if (String(row.owner_id).startsWith('housebot_')) continue;
      const existing = availableHouse.filter(item => true);
      const ownerItems = JSON.parse(row.items_json);
      const value = ownerItems.reduce((total, item) => total + item.v, 0);
      const selected = chooseBotItems(value, existing, row.max_items || 5);
      if (!selected.length) continue;
      const botIndex = Math.floor(Math.random() * settings.bot_count) + 1;
      try {
        inTransaction(() => {
          const current = statement('SELECT * FROM matches WHERE id = ? AND finished_at IS NULL AND joiner_id IS NULL').get(row.id);
          if (!current) return;
          removeHouseItems(selected);
          const bot = houseBotProfiles[botIndex - 1];
          const owner = JSON.parse(current.owner_json);
          const match = { ...current, commitment: current.commitment, seed: current.seed, created_at: current.created_at, side: current.side };
          settleMatch(match, owner, bot, JSON.parse(current.items_json), selected, true);
        });
        return;
      } catch (error) {
        if (error.status !== 409) console.error('House bot could not join a flip:', error);
      }
    }
  }
  async function sendStoppedWebhook(reason) {
    if (!webhookUrl) return;
    let url;
    try { url = new URL(webhookUrl); } catch (error) { console.error('HOUSE_BOT_WEBHOOK_URL is invalid:', error.message); return; }
    if (url.protocol !== 'https:') {
      console.error('HOUSE_BOT_WEBHOOK_URL must use HTTPS.');
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await requestFetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: json({ event: 'house_bots_stopped', reason, stoppedAt: new Date().toISOString() }),
        signal: controller.signal, redirect: 'error'
      });
      if (!response.ok) console.error(`House-bot webhook returned HTTP ${response.status}.`);
    } catch (error) {
      console.error('House-bot stop webhook failed:', error.message);
    } finally { clearTimeout(timer); }
  }
  function stopExpiredRun() {
    const settings = houseSettings();
    if (!settings.enabled || settings.expires_at > Date.now()) return;
    statement('UPDATE house_settings SET enabled = 0 WHERE id = 1 AND enabled = 1 AND expires_at <= ?').run(Date.now());
    void sendStoppedWebhook('scheduled duration elapsed');
  }
  function finishGiveaways() {
    const expired = statement("SELECT id FROM giveaways WHERE status = 'active' AND ends_at <= ?").all(Date.now());
    for (const { id } of expired) {
      try {
        inTransaction(() => {
          const giveaway = statement("SELECT * FROM giveaways WHERE id = ? AND status = 'active' AND ends_at <= ?").get(id, Date.now());
          if (!giveaway) return;
          const entries = statement('SELECT user_id, user_json FROM giveaway_entries WHERE giveaway_id = ?').all(id);
          const winner = entries.length ? entries[crypto.randomInt(entries.length)] : { user_id: giveaway.host_id, user_json: giveaway.host_json };
          insertInventoryItem(winner.user_id, JSON.parse(giveaway.prize_json));
          statement('UPDATE giveaways SET status = ?, winner_json = ? WHERE id = ?').run('ended', winner.user_json, id);
        });
      } catch (error) { console.error(`Could not finish giveaway ${id}:`, error); }
    }
  }

  const applySchemaInventory = userId => {
    if (loadInventory(userId).length || !catalog.length) return;
    const seed = catalog.slice().sort(() => Math.random() - 0.5).slice(0, Math.min(6, catalog.length));
    for (const item of seed) insertInventoryItem(userId, { ...item, id: randomId(8) });
  };

  async function parseBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw httpError(413, 'Request body is too large.');
      chunks.push(chunk);
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch (error) { throw httpError(400, 'Invalid JSON body.'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw httpError(400, 'Request body must be a JSON object.');
    return value;
  }
  function httpError(status, message) {
    const error = new Error(message);
    error.status = status;
    return error;
  }
  function respond(response, status, value) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(json(value));
  }
  async function robloxUser(username) {
    const response = await requestFetch('https://users.roblox.com/v1/usernames/users', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: json({ usernames: [username], excludeBannedUsers: true }),
      signal: AbortSignal.timeout(7000)
    });
    if (!response.ok) throw httpError(502, 'Roblox user lookup is unavailable.');
    const payload = await response.json();
    const result = Array.isArray(payload.data) ? payload.data[0] : null;
    if (!result || !/^\d+$/.test(String(result.id))) throw httpError(404, 'Roblox username was not found.');
    const id = String(result.id);
    let avatar = '';
    try {
      const thumbnailResponse = await requestFetch(
        `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${id}&size=150x150&format=Png&isCircular=false`,
        { signal: AbortSignal.timeout(7000) }
      );
      if (thumbnailResponse.ok) {
        const thumbnails = await thumbnailResponse.json();
        const imageUrl = Array.isArray(thumbnails.data) ? thumbnails.data[0] && thumbnails.data[0].imageUrl : '';
        if (typeof imageUrl === 'string') {
          const image = new URL(imageUrl);
          if (image.protocol === 'https:' && image.hostname === 'tr.rbxcdn.com') avatar = image.href;
        }
      } else {
        console.warn(`Roblox avatar lookup returned HTTP ${thumbnailResponse.status} for user ${id}.`);
      }
    } catch (error) {
      console.warn(`Roblox avatar lookup failed for user ${id}:`, error.message);
    }
    return { id, name: result.name, display: result.displayName || result.name, avatar };
  }
  async function loadHouseBotProfiles() {
    try {
      const response = await requestFetch('https://users.roblox.com/v1/usernames/users', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: json({ usernames: BOT_NAMES, excludeBannedUsers: true }),
        signal: AbortSignal.timeout(7000)
      });
      if (!response.ok) throw new Error(`Roblox username lookup returned HTTP ${response.status}.`);
      const payload = await response.json();
      const users = Array.isArray(payload.data) ? payload.data : [];
      const usersByName = new Map(users.map(user => [String(user.name || '').toLowerCase(), user]));
      const resolved = BOT_NAMES.map((name, index) => {
        const user = usersByName.get(name.toLowerCase());
        return {
          id: `housebot_${index + 1}`, name: user ? user.name : name,
          display: user && (user.displayName || user.name) || name,
          av: '', robloxId: user && /^\d+$/.test(String(user.id)) ? String(user.id) : '',
          isBot: true, isHouseBot: true
        };
      });
      const missing = BOT_NAMES.filter(name => !usersByName.has(name.toLowerCase()));
      if (missing.length) console.warn('Roblox profiles not found for house bots:', missing.join(', '));
      const ids = resolved.map(user => user.robloxId).filter(Boolean);
      if (ids.length) {
        const thumbnailResponse = await requestFetch(
          `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${ids.join(',')}&size=150x150&format=Png&isCircular=false`,
          { signal: AbortSignal.timeout(7000) }
        );
        if (!thumbnailResponse.ok) {
          console.warn(`Roblox house-bot avatar lookup returned HTTP ${thumbnailResponse.status}.`);
        } else {
          const thumbnails = await thumbnailResponse.json();
          const images = new Map((Array.isArray(thumbnails.data) ? thumbnails.data : [])
            .filter(item => item && /^\d+$/.test(String(item.targetId)) && item.state === 'Completed')
            .map(item => [String(item.targetId), item.imageUrl]));
          for (const user of resolved) {
            const imageUrl = images.get(user.robloxId);
            if (!imageUrl) continue;
            try {
              const image = new URL(imageUrl);
              if (image.protocol === 'https:' && image.hostname === 'tr.rbxcdn.com') user.av = image.href;
            } catch (error) {
              console.warn(`Invalid Roblox headshot URL for house bot ${user.name}:`, error.message);
            }
          }
        }
      }
      houseBotProfiles = resolved;
    } catch (error) {
      console.warn('Could not load Roblox house-bot profiles:', error.message);
    } finally {
      houseBotProfilesReady = true;
    }
  }
  async function handleApi(request, response, url) {
    const { pathname } = url;
    const method = request.method;
    if (method === 'POST' && pathname.startsWith('/api/')) ensureSameOrigin(request);

    if (method === 'POST' && pathname === '/api/auth/start') {
      rateLimit(request, 'auth-start', 5, 10 * 60 * 1000);
      const body = await parseBody(request);
      const username = String(body.username || '').trim();
      if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw httpError(400, 'Enter a valid Roblox username.');
      const roblox = await robloxUser(username);
      const phrase = Array.from({ length: 4 }, () => WORDS[crypto.randomInt(WORDS.length)]).join(' ');
      statement('INSERT INTO challenges(user_id, phrase_hash, expires_at, attempts) VALUES(?, ?, ?, 0) ON CONFLICT(user_id) DO UPDATE SET phrase_hash = excluded.phrase_hash, expires_at = excluded.expires_at, attempts = 0')
        .run(roblox.id, tokenHash(normalizedPhrase(phrase)), Date.now() + CHALLENGE_MS);
      respond(response, 200, { id: roblox.id, name: roblox.name, display: roblox.display, av: roblox.avatar, phrase });
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/verify') {
      rateLimit(request, 'auth-verify', 15, 10 * 60 * 1000);
      const body = await parseBody(request);
      const id = String(body.id || ''), phrase = tokenHash(normalizedPhrase(body.phrase));
      if (!/^\d+$/.test(id) || !body.phrase) throw httpError(400, 'Invalid verification request.');
      const challenge = statement('SELECT phrase_hash, expires_at, attempts FROM challenges WHERE user_id = ?').get(id);
      if (!challenge || challenge.expires_at <= Date.now() || challenge.attempts >= 5) throw httpError(400, 'Verification expired. Request a new phrase.');
      statement('UPDATE challenges SET attempts = attempts + 1 WHERE user_id = ?').run(id);
      const expected = Buffer.from(challenge.phrase_hash, 'hex');
      const actual = Buffer.from(phrase, 'hex');
      if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) throw httpError(403, 'The verification phrase was not found in the Roblox bio.');
      const bioResponse = await requestFetch(`https://users.roblox.com/v1/users/${id}`, { signal: AbortSignal.timeout(7000) });
      if (!bioResponse.ok) throw httpError(502, 'Could not verify the Roblox profile right now.');
      const bio = String((await bioResponse.json()).description || '');
      const phraseFound = normalizedPhrase(bio).includes(normalizedPhrase(body.phrase));
      if (!phraseFound) throw httpError(403, 'The verification phrase was not found in the Roblox bio.');
      const lookup = await robloxUser(String(body.username || ''));
      if (lookup.id !== id) throw httpError(403, 'Roblox profile changed during verification; request a new phrase.');
      statement('INSERT INTO users(id, username, display_name, avatar) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET username = excluded.username, display_name = excluded.display_name, avatar = excluded.avatar')
        .run(id, lookup.name, lookup.display, lookup.avatar);
      statement('DELETE FROM challenges WHERE user_id = ?').run(id);
      const token = randomId(32), expires = Date.now() + SESSION_MS;
      statement('INSERT INTO sessions(token_hash, user_id, expires_at) VALUES(?, ?, ?)').run(tokenHash(token), id, expires);
      inTransaction(() => applySchemaInventory(id));
      setCookie(response, token, Math.floor(SESSION_MS / 1000));
      respond(response, 200, profile(id));
      return;
    }
    if (method === 'GET' && pathname === '/api/session') {
      let user = requestUser(request);
      if (!user) return respond(response, 200, { user: null });
      if (user.av.includes('/Avatar/Png/')) {
        try {
          const lookup = await robloxUser(user.name);
          if (lookup.id === String(user.id) && lookup.avatar) {
            statement('UPDATE users SET avatar = ? WHERE id = ?').run(lookup.avatar, user.id);
            user = profile(user.id);
          }
        } catch (error) {
          console.warn(`Could not refresh the Roblox headshot for user ${user.id}:`, error.message);
        }
      }
      respond(response, 200, { user });
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/logout') {
      const user = requestUser(request);
      const match = String(request.headers.cookie || '').match(/(?:^|;\s*)sabflip_session=([a-f0-9]{64})(?:;|$)/);
      if (match) statement('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(match[1]));
      clearCookie(response);
      respond(response, 200, { ok: true, user: user && user.id });
      return;
    }
    if (method === 'GET' && pathname === '/api/state') {
      const user = requireUser(request);
      respond(response, 200, stateFor(user));
      return;
    }
    if (method === 'POST' && pathname === '/api/inventory/deposit') {
      const user = requireUser(request);
      const body = await parseBody(request);
      if (!Array.isArray(body.items) || !body.items.length || body.items.length > 100) throw httpError(400, 'Choose between 1 and 100 catalog items.');
      const items = body.items.map(name => catalog.find(item => item.n === name));
      if (items.some(item => !item)) throw httpError(400, 'One or more catalog items are unavailable.');
      inTransaction(() => items.forEach(item => insertInventoryItem(user.id, { ...item, id: randomId(8) })));
      respond(response, 200, { inventory: loadInventory(user.id) });
      return;
    }
    if (method === 'POST' && pathname === '/api/inventory/withdraw') {
      const user = requireUser(request);
      const body = await parseBody(request);
      const items = getUserItems(user.id, body.itemIds);
      inTransaction(() => removeItems(user.id, items));
      respond(response, 200, { inventory: loadInventory(user.id) });
      return;
    }
    const tipMatch = method === 'POST' && pathname === '/api/tip';
    if (tipMatch) {
      const user = requireUser(request);
      const body = await parseBody(request);
      const recipientId = String(body.recipientId || '');
      if (!/^\d+$/.test(recipientId) || recipientId === String(user.id)) throw httpError(400, 'Choose another verified player.');
      const recipient = profile(recipientId);
      if (!recipient) throw httpError(404, 'That player has not logged in yet.');
      const [item] = getUserItems(user.id, [body.itemId]);
      inTransaction(() => {
        removeItems(user.id, [item]);
        insertInventoryItem(recipientId, item);
      });
      respond(response, 200, { inventory: loadInventory(user.id), recipient: { id: recipient.id, name: recipient.name } });
      return;
    }
    if (method === 'POST' && pathname === '/api/giveaways') {
      const user = requireUser(request);
      const body = await parseBody(request);
      const duration = Number(body.durationMs);
      if (![60000, 300000, 600000, 1800000, 3600000].includes(duration)) throw httpError(400, 'Choose a supported giveaway duration.');
      const [prize] = getUserItems(user.id, [body.itemId]);
      const id = randomId(8), host = { id: user.id, name: user.name };
      inTransaction(() => {
        removeItems(user.id, [prize]);
        statement('INSERT INTO giveaways(id, host_id, host_json, prize_json, created_at, ends_at, status) VALUES(?, ?, ?, ?, ?, ?, ?)')
          .run(id, user.id, json(host), json(prize), Date.now(), Date.now() + duration, 'active');
      });
      respond(response, 201, { state: stateFor(user) });
      return;
    }
    const giveawayJoin = pathname.match(/^\/api\/giveaways\/([a-f0-9]+)\/join$/);
    if (method === 'POST' && giveawayJoin) {
      const user = requireUser(request);
      const id = giveawayJoin[1], now = Date.now();
      const played = Number(statement('SELECT COUNT(*) AS count FROM matches WHERE finished_at > ? AND (owner_id = ? OR joiner_id = ?)').get(now - 86400000, String(user.id), String(user.id)).count);
      if (played < 3) throw httpError(403, `Play ${3 - played} more games in the past 24 hours to enter.`);
      const giveaway = statement("SELECT id FROM giveaways WHERE id = ? AND status = 'active' AND ends_at > ?").get(id, now);
      if (!giveaway) throw httpError(409, 'That giveaway has ended.');
      try {
        statement('INSERT INTO giveaway_entries(giveaway_id, user_id, user_json) VALUES(?, ?, ?)')
          .run(id, user.id, json({ id: user.id, name: user.name }));
      } catch (error) {
        if (!String(error.message).includes('UNIQUE')) throw error;
        throw httpError(409, 'You already joined this giveaway.');
      }
      respond(response, 200, { state: stateFor(user) });
      return;
    }
    if (method === 'POST' && pathname === '/api/matches') {
      const user = requireUser(request);
      const body = await parseBody(request);
      if (!['H', 'T'].includes(body.side)) throw httpError(400, 'Choose heads or tails.');
      const items = getUserItems(user.id, body.itemIds);
      if (items.length > 50) throw httpError(400, 'A flip can include at most 50 items per side.');
      const seed = randomId(32), id = randomId(8), commitment = crypto.createHash('sha256').update(seed).digest('hex');
      const max = Number(body.maxItems) || 0;
      if (!Number.isInteger(max) || max < 0 || max > 50) throw httpError(400, 'Invalid item limit.');
      const owner = { id: user.id, name: user.name, display: user.display, av: user.av };
      inTransaction(() => {
        removeItems(user.id, items);
        statement('INSERT INTO matches(id, owner_id, owner_json, side, items_json, max_items, seed, commitment, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, user.id, json(owner), body.side, json(items), max, seed, commitment, Date.now());
      });
      respond(response, 201, { match: matchesForState().find(match => match.id === id), inventory: loadInventory(user.id) });
      return;
    }
    const joinPath = pathname.match(/^\/api\/matches\/([a-f0-9]+)\/join$/);
    if (method === 'POST' && joinPath) {
      const user = requireUser(request);
      const body = await parseBody(request);
      const result = startMatch(joinPath[1], user, body.itemIds);
      respond(response, 200, { result, state: stateFor(user) });
      return;
    }
    const cancelPath = pathname.match(/^\/api\/matches\/([a-f0-9]+)\/cancel$/);
    if (method === 'POST' && cancelPath) {
      const user = requireUser(request);
      const id = cancelPath[1];
      inTransaction(() => {
        const row = statement('SELECT * FROM matches WHERE id = ? AND owner_id = ? AND finished_at IS NULL AND joiner_id IS NULL').get(id, user.id);
        if (!row) throw httpError(409, 'That flip can no longer be cancelled.');
        for (const item of JSON.parse(row.items_json)) insertInventoryItem(user.id, item);
        statement('DELETE FROM matches WHERE id = ?').run(id);
      });
      respond(response, 200, { state: stateFor(user) });
      return;
    }
    if (method === 'GET' && pathname === '/api/owner/house') {
      requireOwnerConfigured();
      requireOwner(request);
      const settings = houseSettings();
      const items = loadHouseInventory();
      const ledger = statement('SELECT id, created_at, kind, reference_id, item_json, note FROM house_ledger ORDER BY created_at DESC LIMIT 200').all()
        .map(row => ({ id: row.id, createdAt: row.created_at, kind: row.kind, referenceId: row.reference_id, item: JSON.parse(row.item_json), note: row.note }));
      respond(response, 200, {
        settings: { enabled: !!settings.enabled, botCount: settings.bot_count, durationMinutes: settings.duration_minutes, startedAt: settings.started_at, expiresAt: settings.expires_at },
        items, ledger, webhookConfigured: !!webhookUrl,
        recipients: verifiedUsers.all().map(row => ({ id: row.id, name: row.username, display: row.display_name })),
        feeRule: 'House-bot flips tax the closest whole-item bundle in the 14–15% range; only if none exists may it use 15–17%. Otherwise the flip has no item tax.'
      });
      return;
    }
    if (method === 'POST' && pathname === '/api/owner/house/settings') {
      requireOwnerConfigured();
      requireOwner(request);
      rateLimit(request, 'owner-house-settings', 30, 60 * 1000);
      const body = await parseBody(request);
      const enabled = body.enabled === true;
      const botCount = Number(body.botCount), duration = Number(body.durationMinutes);
      if (!Number.isInteger(botCount) || botCount < 1 || botCount > BOT_LIMIT) throw httpError(400, `Choose between 1 and ${BOT_LIMIT} bots.`);
      if (!Number.isInteger(duration) || duration < 1 || duration > 1440) throw httpError(400, 'Duration must be between 1 minute and 24 hours.');
      const now = Date.now();
      const previous = houseSettings();
      const expiresAt = enabled ? now + duration * 60000 : 0;
      statement('UPDATE house_settings SET enabled = ?, bot_count = ?, duration_minutes = ?, started_at = ?, expires_at = ? WHERE id = 1')
        .run(enabled ? 1 : 0, botCount, duration, enabled ? now : 0, expiresAt);
      if (!enabled && previous.enabled) void sendStoppedWebhook('manually stopped by owner');
      respond(response, 200, { enabled, botCount, durationMinutes: duration, startedAt: enabled ? now : 0, expiresAt });
      return;
    }
    if (method === 'POST' && pathname === '/api/owner/house/fund') {
      requireOwnerConfigured();
      const user = requireOwner(request);
      const body = await parseBody(request);
      const items = getUserItems(user.id, body.itemIds);
      inTransaction(() => {
        removeItems(user.id, items);
        for (const item of items) addHouseItem(item, 'funding', 'owner-funding', 'Funded by the verified owner.');
      });
      respond(response, 200, { inventory: loadInventory(user.id), houseItems: loadHouseInventory() });
      return;
    }
    if (method === 'POST' && pathname === '/api/owner/house/payout') {
      requireOwnerConfigured();
      const owner = requireOwner(request);
      const body = await parseBody(request);
      const recipientId = String(body.recipientId || '');
      if (!/^\d+$/.test(recipientId)) throw httpError(400, 'Choose a verified account to receive the items.');
      const recipient = profile(recipientId);
      if (!recipient) throw httpError(404, 'That account has not logged in yet.');
      const ids = body.itemIds;
      if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some(id => typeof id !== 'string' || id.length > 40)) {
        throw httpError(400, 'Choose between 1 and 50 house items.');
      }
      if (new Set(ids).size !== ids.length) throw httpError(400, 'A house item can only be selected once.');
      const houseItemMap = new Map(loadHouseInventory().map(item => [item.id, item]));
      const items = ids.map(id => houseItemMap.get(id));
      if (items.some(item => !item)) throw httpError(409, 'One or more selected items are no longer in the house balance.');
      inTransaction(() => {
        removeHouseItems(items);
        for (const item of items) {
          insertInventoryItem(recipient.id, item);
          statement('INSERT INTO house_ledger(id, created_at, kind, reference_id, item_json, note) VALUES(?, ?, ?, ?, ?, ?)')
            .run(randomId(12), Date.now(), 'payout', recipient.id, json(item), `Paid out to ${recipient.name}.`);
        }
      });
      respond(response, 200, {
        recipient: { id: recipient.id, name: recipient.name },
        ownerInventory: String(recipient.id) === String(owner.id) ? loadInventory(owner.id) : undefined,
        houseItems: loadHouseInventory()
      });
      return;
    }
    if (method === 'POST' && pathname === '/api/owner/catalog') {
      requireOwnerConfigured();
      requireOwner(request);
      const body = await parseBody(request);
      if (!Array.isArray(body.items) || !body.items.length || body.items.length > 10000) throw httpError(400, 'Catalog must contain 1 to 10,000 items.');
      const next = body.items.map(item => ({
        n: String(item.n || item.name || '').trim().slice(0, 80),
        v: Number(item.v || item.value),
        r: String(item.r || item.rarity || 'Common').slice(0, 24),
        img: /^https:\/\//i.test(String(item.img || item.image || '')) ? String(item.img || item.image).slice(0, 2000) : ''
      }));
      if (next.some(item => !item.n || !Number.isSafeInteger(item.v) || item.v < 1)) throw httpError(400, 'Catalog contains invalid item names or values.');
      const unique = new Map(next.map(item => [item.n, item]));
      catalog = [...unique.values()];
      fs.writeFileSync(path.join(dataDir, 'items.json'), json(catalog.map(item => ({ name: item.n, value: item.v, rarity: item.r, image: item.img }))), 'utf8');
      respond(response, 200, { count: catalog.length });
      return;
    }
    throw httpError(404, 'API route not found.');
  }

  async function handler(request, response) {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      try { await handleApi(request, response, url); }
      catch (error) {
        if (response.headersSent) { response.destroy(error); return; }
        const status = Number(error.status) || 500;
        if (status >= 500) console.error('API request failed:', error);
        respond(response, status, { error: status >= 500 ? 'The request could not be completed.' : error.message });
      }
      return;
    }
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); }
    catch (error) { response.writeHead(400); response.end('Invalid path'); return; }
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = path.resolve(root, `.${pathname}`);
    const relative = path.relative(root, file);
    if (relative.startsWith('..') || path.isAbsolute(relative) || relative.split(path.sep).includes('data') && !relative.endsWith(`${path.sep}items.json`)) {
      response.writeHead(403); response.end('Forbidden'); return;
    }
    fs.readFile(file, (error, contents) => {
      if (error) { response.writeHead(error.code === 'ENOENT' ? 404 : 500); response.end(error.code === 'ENOENT' ? 'Not found' : 'Read failed'); return; }
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };
      response.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(contents);
    });
  }

  if (!options.disableAutomation) void loadHouseBotProfiles();
  const timer = options.disableAutomation ? null : setInterval(() => {
    stopExpiredRun();
    finishGiveaways();
    try { autoJoinHouseBots(); } catch (error) { console.error('House-bot automation failed:', error); }
  }, 3000);
  if (timer) timer.unref();
  return { handler, db, close: () => { if (timer) clearInterval(timer); db.close(); }, chooseTaxItems, stateFor };
}

module.exports = { createBackend, chooseTaxItems };
