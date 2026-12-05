// saveData.js
// Saving and loading: games in progress, and the player's PROFILE (what they
// have unlocked across games). No graphics and no network. Today it writes to
// the browser's own storage; the same manager can later write to Firebase by
// giving it a different backend (see "BACKENDS").
//
// ---------------------------------------------------------------
// WHAT IS SAVED
// ---------------------------------------------------------------
//  GAME SAVES: the whole game of turnResolver.js. It is plain JSON and holds
//    everything needed to continue, even in the middle of a turn or a battle
//    (battles keep their random state). A game is only a few KB.
//    Slots: "auto" (written by the game itself) and "slot1".."slot3" (by
//    hand). A slot is any short name of letters, digits, "-" and "_".
//  PROFILE: what belongs to the player, not to one game:
//    unlocks (e.g. the archer), campaign progress (missions and stars),
//    stats (games played, won, lost) and small settings.
//
// SAFETY
//  - Every save is written as { format, version, kind, savedAt, data }.
//  - Loading checks the structure of the game (validateGame) and refuses a
//    corrupted or hand-edited save with a clear message, instead of loading
//    something that would crash the game later.
//  - Saving may fail (browser storage full, or blocked in private mode). The
//    functions then return { ok: false, code, reason } and never throw.
//
// BACKENDS
//  A backend stores text under keys:
//     { name, persistent, get(key), set(key, text), remove(key), keys(prefix) }
//  all returning promises. createLocalStorageBackend() uses the browser's
//  localStorage, createMemoryBackend() keeps things in memory (tests, and the
//  fallback when the browser blocks storage: then persistent is false and
//  nothing survives a reload). A Firebase backend can be added later with the
//  same five functions.
//
// MERGING PROFILES
//  mergeProfiles() combines two profiles without losing anything: unlocks are
//  joined, campaign results keep the best, counters keep the larger value.
//  Use it when a guest signs in with Google and the guest's progress must join
//  the account's.
//
// ORDER OF WRITES
//  saveGame() writes the save itself FIRST and only then updates the slot
//  list, so even a page that is closing leaves the newest save readable (the
//  list is rebuilt from the saves if it is missing or stale).
//
// All the save/load functions return promises. Pure helpers (validateGame,
// the profile functions, describeSave) are synchronous.

import { CONFIG } from "./config.js";
import { validateRoster } from "./army.js";
import { deserializeVillages } from "./villages.js";
import { deserializeMonsters } from "./monsters.js";

const SV = CONFIG.SAVE;

export const FORMAT = "worldbattle-save";
export const VERSION = 1;
const SLOT_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const STAGES = ["orders", "after_movement", "contests", "economy", "monsters", "finalize"];

const fail = (code, reason, extra = {}) => ({ ok: false, code, reason, ...extra });

export function isValidSlot(slot) {
  return typeof slot === "string" && SLOT_RE.test(slot);
}

// ---------------------------------------------------------------
// Backends
// ---------------------------------------------------------------

export function createMemoryBackend() {
  const data = new Map();
  return {
    name: "memory",
    persistent: false,
    async get(key) {
      return data.has(key) ? data.get(key) : null;
    },
    async set(key, text) {
      data.set(key, String(text));
    },
    async remove(key) {
      data.delete(key);
    },
    async keys(prefix = "") {
      return [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
  };
}

// The browser's localStorage, or null if it cannot be used (blocked, or
// private mode in some browsers).
export function createLocalStorageBackend(storage) {
  let s = storage;
  if (s === undefined) {
    try {
      s = typeof localStorage !== "undefined" ? localStorage : null;
    } catch (e) {
      s = null;
    }
  }
  try {
    if (!s) return null;
    s.setItem("__wb_probe__", "1");
    s.removeItem("__wb_probe__");
  } catch (e) {
    return null;
  }
  return {
    name: "localStorage",
    persistent: true,
    async get(key) {
      return s.getItem(key);
    },
    async set(key, text) {
      s.setItem(key, text);
    },
    async remove(key) {
      s.removeItem(key);
    },
    async keys(prefix = "") {
      const out = [];
      for (let i = 0; i < s.length; i++) {
        const k = s.key(i);
        if (k && k.startsWith(prefix)) out.push(k);
      }
      return out.sort();
    },
  };
}

// localStorage if the window allows it, otherwise memory.
export function createBestBackend(win) {
  let storage;
  try {
    storage = win ? win.localStorage : undefined;
  } catch (e) {
    storage = null;
  }
  return createLocalStorageBackend(storage) || createMemoryBackend();
}

function storageErrorCode(e) {
  const quota = e && (e.name === "QuotaExceededError" || e.name === "NS_ERROR_DOM_QUOTA_REACHED" || e.code === 22 || e.code === 1014);
  return quota ? "quota" : "unavailable";
}

// ---------------------------------------------------------------
// Checking a game
// ---------------------------------------------------------------

// Returns a list of problems. An empty list means the game can be loaded.
export function validateGame(g) {
  const problems = [];
  const bad = (m) => problems.push(m);
  const isInt = Number.isInteger;
  const isObject = (x) => x && typeof x === "object" && !Array.isArray(x);
  if (!isObject(g)) return ["The save does not contain a game."];

  if (!(typeof g.seed === "string" || typeof g.seed === "number")) bad("The map seed is missing.");
  if (!isInt(g.turn) || g.turn < 1) bad("The turn number is not valid.");
  if (!["ai", "pvp"].includes(g.mode)) bad("The game mode is not valid.");
  if (!Array.isArray(g.players) || g.players.length < 1 || g.players.some((p) => !p || typeof p.ownerId !== "string")) bad("The player list is not valid.");
  if (!isObject(g.world) || !isInt(g.world.widthTiles) || !isInt(g.world.heightTiles) || !Array.isArray(g.world.armies) || !Array.isArray(g.world.things)) {
    bad("The map is not valid.");
  }
  for (const key of ["armies", "villages", "monsters", "eliminated", "turnLog"]) if (!Array.isArray(g[key])) bad(`"${key}" must be a list.`);
  for (const key of ["economies", "progression", "unlocked", "battles"]) if (!isObject(g[key])) bad(`"${key}" must be an object.`);
  if (!isInt(g.nextId) || g.nextId < 1 || !isInt(g.monsterNextId) || g.monsterNextId < 1) bad("The id counters are not valid.");
  if (typeof g.over !== "boolean") bad("The game-over flag is missing.");
  if (problems.length > 0) return problems; // deeper checks need this much structure

  // Armies
  try {
    const armyIds = new Set();
    const stackIds = new Set();
    for (const a of g.armies) {
      if (!a || typeof a.id !== "string" || typeof a.ownerId !== "string" || !Array.isArray(a.stacks)) {
        bad("An army is not valid.");
        continue;
      }
      if (armyIds.has(a.id) || stackIds.has(a.id)) bad(`Duplicate id "${a.id}".`);
      armyIds.add(a.id);
      for (const s of a.stacks) {
        if (s && (stackIds.has(s.id) || armyIds.has(s.id))) bad(`Duplicate id "${s.id}".`);
        if (s) stackIds.add(s.id);
      }
    }
    if (problems.length === 0) {
      for (const owner of [...new Set(g.armies.map((a) => a.ownerId))]) {
        for (const issue of validateRoster(g.armies.filter((a) => a.ownerId === owner), { enforceLimits: false })) bad(`${owner}: ${issue}`);
      }
      const worldIds = g.world.armies.map((w) => w && w.id);
      if (worldIds.length !== armyIds.size || worldIds.some((id) => !armyIds.has(id))) bad("The map and the armies do not match.");
      if (g.world.armies.some((w) => !w || !isInt(w.x) || !isInt(w.y) || typeof w.ownerId !== "string")) bad("An army has no valid position.");
    }
  } catch (e) {
    bad("The armies are malformed.");
  }

  // Villages and monsters
  try {
    if (deserializeVillages(g.villages).length !== g.villages.length) bad("A village is not valid.");
    if (deserializeMonsters(g.monsters).length !== g.monsters.length) bad("A monster is not valid.");
  } catch (e) {
    bad("The villages or monsters are malformed.");
  }

  // Players' money and levels
  for (const p of g.players) {
    const eco = g.economies[p.ownerId];
    if (!isObject(eco) || !isInt(eco.gold) || eco.gold < 0 || !isInt(eco.debt) || eco.debt < 0) bad(`The gold of ${p.ownerId} is not valid.`);
    const prog = g.progression[p.ownerId];
    if (!isObject(prog) || !isObject(prog.levels) || !isObject(prog.xp) || !isObject(prog.pendingXp)) bad(`The levels of ${p.ownerId} are not valid.`);
    if (!Array.isArray(g.unlocked[p.ownerId])) bad(`The unlocks of ${p.ownerId} are not valid.`);
  }

  // The turn in progress
  for (const [id, b] of Object.entries(g.battles)) {
    if (!b || b.id !== id || !isObject(b.state) || !Array.isArray(b.actions) || typeof b.done !== "boolean" || !isObject(b.meta)) bad(`Battle "${id}" is not valid.`);
  }
  if (g.resolution !== null && (!isObject(g.resolution) || !STAGES.includes(g.resolution.stage))) bad("The turn in progress is not valid.");
  if (g.lastTurn !== null && g.lastTurn !== undefined && (!isObject(g.lastTurn) || !isInt(g.lastTurn.turn) || !Array.isArray(g.lastTurn.log) || !isObject(g.lastTurn.battles))) {
    bad("The last turn's record is not valid.");
  }
  return problems;
}

// A smaller copy of a game for saving. With keepReplays false, last turn's
// battles keep only their summary (no replay), which the viewer skips.
export function compactGame(game, { keepReplays = SV.KEEP_LAST_TURN_REPLAYS } = {}) {
  if (keepReplays || !game.lastTurn) return game;
  const battles = {};
  for (const [id, b] of Object.entries(game.lastTurn.battles)) {
    battles[id] = { id: b.id, kind: b.kind, meta: b.meta, done: b.done, result: b.result };
  }
  return { ...game, lastTurn: { ...game.lastTurn, battles } };
}

// ---------------------------------------------------------------
// Slot information
// ---------------------------------------------------------------

// What the "Load game" list needs to know about a save.
export function buildMeta(slot, game, savedAt, bytes) {
  const human = (game.players.find((p) => !p.isAI) || game.players[0]).ownerId;
  return {
    slot,
    savedAt,
    seed: String(game.seed),
    turn: game.turn,
    mode: game.mode,
    over: game.over,
    winnerOwnerId: game.winnerOwnerId ?? null,
    inBattle: !!game.resolution,
    armies: game.armies.filter((a) => a.ownerId === human).length,
    villages: game.villages.filter((v) => v.ownerId === human).length,
    gold: game.economies[human] ? game.economies[human].gold : 0,
    bytes,
  };
}

function ago(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

// One line for a slot: "Turn 12 · 2 armies · 4 villages · 5 min ago".
export function describeSave(meta, now = Date.now()) {
  const parts = [`Turn ${meta.turn}`];
  if (meta.over) parts.push(meta.winnerOwnerId === null ? "draw" : "finished");
  else if (meta.inBattle) parts.push("in a battle");
  parts.push(`${meta.armies} army${meta.armies === 1 ? "" : "s"}`, `${meta.villages} village${meta.villages === 1 ? "" : "s"}`, ago(now - meta.savedAt));
  return parts.join(" · ");
}

// ---------------------------------------------------------------
// The profile
// ---------------------------------------------------------------
// {
//   format, version, createdAt, updatedAt,
//   unlocks:  ["unlock_archers", ...],
//   campaign: { completed: { missionId: { stars, bestTurn } } },
//   stats:    { gamesPlayed, wins, losses, draws },
//   settings: { key: string | number | boolean }
// }

export function createProfile(now = Date.now()) {
  return {
    format: "worldbattle-profile",
    version: 1,
    createdAt: now,
    updatedAt: now,
    unlocks: [],
    campaign: { completed: {} },
    stats: { gamesPlayed: 0, wins: 0, losses: 0, draws: 0 },
    settings: {},
  };
}

function nonNegInt(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// Makes any saved or received profile safe: right shape, whole numbers,
// unknown things dropped.
export function sanitizeProfile(raw, now = Date.now()) {
  const p = createProfile(now);
  if (!raw || typeof raw !== "object") return p;
  p.createdAt = nonNegInt(raw.createdAt) || p.createdAt;
  p.updatedAt = nonNegInt(raw.updatedAt) || p.updatedAt;
  if (Array.isArray(raw.unlocks)) p.unlocks = [...new Set(raw.unlocks.filter((u) => typeof u === "string" && u.length > 0 && u.length <= 80))].sort();
  const done = raw.campaign && raw.campaign.completed;
  if (done && typeof done === "object") {
    for (const [id, r] of Object.entries(done)) {
      if (!id || id.length > 80 || !r || typeof r !== "object") continue;
      const entry = { stars: Math.min(3, nonNegInt(r.stars)) };
      if (r.bestTurn !== undefined && nonNegInt(r.bestTurn) > 0) entry.bestTurn = nonNegInt(r.bestTurn);
      p.campaign.completed[id] = entry;
    }
  }
  if (raw.stats && typeof raw.stats === "object") {
    for (const key of Object.keys(p.stats)) p.stats[key] = nonNegInt(raw.stats[key]);
  }
  if (raw.settings && typeof raw.settings === "object") {
    for (const [k, v] of Object.entries(raw.settings)) {
      if (k.length <= 40 && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) p.settings[k] = v;
    }
  }
  return p;
}

export function unlock(profile, unlockId, now = Date.now()) {
  if (typeof unlockId !== "string" || !unlockId || profile.unlocks.includes(unlockId)) return profile;
  return { ...profile, unlocks: [...profile.unlocks, unlockId].sort(), updatedAt: now };
}

export function hasUnlock(profile, unlockId) {
  return profile.unlocks.includes(unlockId);
}

// Counts a finished game. outcome: "won" | "lost" | "draw".
export function recordGameResult(profile, outcome, now = Date.now()) {
  if (!["won", "lost", "draw"].includes(outcome)) throw new Error(`saveData: bad outcome "${outcome}"`);
  const key = outcome === "won" ? "wins" : outcome === "lost" ? "losses" : "draws";
  return { ...profile, stats: { ...profile.stats, gamesPlayed: profile.stats.gamesPlayed + 1, [key]: profile.stats[key] + 1 }, updatedAt: now };
}

// Records a finished mission, keeping the best result.
export function completeMission(profile, missionId, { stars = 1, turn } = {}, now = Date.now()) {
  const prev = profile.campaign.completed[missionId];
  const entry = { stars: Math.max(prev ? prev.stars : 0, Math.min(3, nonNegInt(stars))) };
  const best = [prev && prev.bestTurn, nonNegInt(turn) || undefined].filter((t) => t > 0);
  if (best.length > 0) entry.bestTurn = Math.min(...best);
  return { ...profile, campaign: { completed: { ...profile.campaign.completed, [missionId]: entry } }, updatedAt: now };
}

export function setSetting(profile, key, value, now = Date.now()) {
  if (typeof key !== "string" || !key || (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")) return profile;
  return { ...profile, settings: { ...profile.settings, [key]: value }, updatedAt: now };
}

// Joins two profiles without losing anything (guest + account). Unlocks are
// united, campaign results keep the best stars and the fastest turn, counters
// keep the larger value (so the same games are not counted twice), and for
// settings the more recently updated profile wins.
export function mergeProfiles(a, b) {
  const x = sanitizeProfile(a);
  const y = sanitizeProfile(b);
  const completed = {};
  for (const id of new Set([...Object.keys(x.campaign.completed), ...Object.keys(y.campaign.completed)])) {
    const r1 = x.campaign.completed[id];
    const r2 = y.campaign.completed[id];
    const entry = { stars: Math.max(r1 ? r1.stars : 0, r2 ? r2.stars : 0) };
    const turns = [r1 && r1.bestTurn, r2 && r2.bestTurn].filter((t) => t > 0);
    if (turns.length > 0) entry.bestTurn = Math.min(...turns);
    completed[id] = entry;
  }
  const newer = x.updatedAt >= y.updatedAt ? x : y;
  const older = newer === x ? y : x;
  const stats = {};
  for (const k of Object.keys(x.stats)) stats[k] = Math.max(x.stats[k], y.stats[k]);
  return {
    format: x.format,
    version: 1,
    createdAt: Math.min(x.createdAt, y.createdAt),
    updatedAt: Math.max(x.updatedAt, y.updatedAt),
    unlocks: [...new Set([...x.unlocks, ...y.unlocks])].sort(),
    campaign: { completed },
    stats,
    settings: { ...older.settings, ...newer.settings },
  };
}

// ---------------------------------------------------------------
// The save manager
// ---------------------------------------------------------------

// backend  a storage backend (createBestBackend(window) in the browser)
// now      clock, injectable for tests
export function createSaveManager({ backend, appId = SV.APP_ID, now = () => Date.now(), keepReplays = SV.KEEP_LAST_TURN_REPLAYS }) {
  if (!backend) throw new Error("saveData: needs a backend");
  const keyOf = (slot) => `${appId}:save:${slot}`;
  const PROFILE_KEY = `${appId}:profile`;
  const INDEX_KEY = `${appId}:index`;

  function parseRecord(text, expectedKind) {
    let record;
    try {
      record = JSON.parse(text);
    } catch (e) {
      return fail("corrupt", "The saved data is damaged and cannot be read.");
    }
    if (!record || record.format !== FORMAT || record.kind !== expectedKind) return fail("corrupt", "That is not a save file of this game.");
    if (!Number.isInteger(record.version) || record.version > VERSION) {
      return fail("unsupported_version", "This save was made by a newer version of the game.");
    }
    return { ok: true, record };
  }

  async function readIndex() {
    try {
      const text = await backend.get(INDEX_KEY);
      const idx = text ? JSON.parse(text) : null;
      if (idx && typeof idx === "object" && idx.slots && typeof idx.slots === "object") return idx;
    } catch (e) {
      /* rebuilt below */
    }
    return null;
  }

  async function rebuildIndex() {
    const slots = {};
    for (const key of await backend.keys(`${appId}:save:`)) {
      try {
        const parsed = parseRecord(await backend.get(key), "game");
        if (parsed.ok && parsed.record.meta) slots[parsed.record.meta.slot] = parsed.record.meta;
      } catch (e) {
        /* an unreadable save is simply not listed */
      }
    }
    const idx = { slots };
    try {
      await backend.set(INDEX_KEY, JSON.stringify(idx));
    } catch (e) {
      /* the list is only a convenience */
    }
    return idx;
  }

  async function writeIndexEntry(slot, meta) {
    try {
      const idx = (await readIndex()) || { slots: {} };
      if (meta) idx.slots[slot] = meta;
      else delete idx.slots[slot];
      await backend.set(INDEX_KEY, JSON.stringify(idx));
    } catch (e) {
      /* the list is rebuilt when needed */
    }
  }

  return {
    backend,
    // false when the browser blocked storage: nothing survives a reload.
    persistent: backend.persistent,

    // ----- games -----
    async saveGame(slot, game) {
      if (!isValidSlot(slot)) return fail("bad_slot", "That slot name is not allowed.");
      const problems = validateGame(game);
      if (problems.length > 0) return fail("invalid_game", `The game cannot be saved: ${problems[0]}`, { problems });
      const compact = compactGame(game, { keepReplays });
      const savedAt = now();
      const record = { format: FORMAT, version: VERSION, kind: "game", savedAt, meta: null, data: compact };
      // The size is part of the meta, so measure with an empty meta first.
      const bytes = JSON.stringify(record).length;
      record.meta = buildMeta(slot, compact, savedAt, bytes);
      try {
        await backend.set(keyOf(slot), JSON.stringify(record)); // the save first
      } catch (e) {
        const code = storageErrorCode(e);
        return fail(code, code === "quota" ? "The browser has no room left to save." : "The browser did not allow saving.");
      }
      await writeIndexEntry(slot, record.meta);
      return { ok: true, meta: record.meta };
    },

    async loadGame(slot) {
      if (!isValidSlot(slot)) return fail("bad_slot", "That slot name is not allowed.");
      let text;
      try {
        text = await backend.get(keyOf(slot));
      } catch (e) {
        return fail("unavailable", "The browser did not allow reading the save.");
      }
      if (text === null || text === undefined) return fail("not_found", "There is no save in that slot.");
      const parsed = parseRecord(text, "game");
      if (!parsed.ok) return parsed;
      const problems = validateGame(parsed.record.data);
      if (problems.length > 0) return fail("invalid_game", `The save is not valid: ${problems[0]}`, { problems });
      return { ok: true, game: parsed.record.data, meta: parsed.record.meta || buildMeta(slot, parsed.record.data, parsed.record.savedAt, text.length) };
    },

    async deleteGame(slot) {
      if (!isValidSlot(slot)) return fail("bad_slot", "That slot name is not allowed.");
      try {
        await backend.remove(keyOf(slot));
      } catch (e) {
        return fail("unavailable", "The browser did not allow deleting the save.");
      }
      await writeIndexEntry(slot, null);
      return { ok: true };
    },

    // Information about every save, newest first.
    async listGames() {
      let idx = await readIndex();
      if (!idx) idx = await rebuildIndex();
      // Trust the saves over the list: check each listed slot still exists.
      const metas = [];
      const present = new Set((await backend.keys(`${appId}:save:`)).map((k) => k.slice(`${appId}:save:`.length)));
      if (Object.keys(idx.slots).length !== present.size || [...present].some((s) => !idx.slots[s])) idx = await rebuildIndex();
      for (const [slot, meta] of Object.entries(idx.slots)) if (present.has(slot)) metas.push(meta);
      return metas.sort((a, b) => b.savedAt - a.savedAt);
    },

    // ----- profile -----
    async loadProfile() {
      try {
        const text = await backend.get(PROFILE_KEY);
        if (text) {
          const parsed = JSON.parse(text);
          if (parsed && parsed.kind === "profile") return sanitizeProfile(parsed.data, now());
        }
      } catch (e) {
        /* a damaged profile starts again empty rather than blocking the game */
      }
      return createProfile(now());
    },

    // Like loadProfile, but tells you when the storage could not be read, so
    // that nothing is overwritten after a failed read (used when syncing with
    // the cloud). Returns { ok: true, profile, found } or { ok: false, code, reason }.
    async readProfile() {
      let text;
      try {
        text = await backend.get(PROFILE_KEY);
      } catch (e) {
        return fail("unavailable", "The profile could not be read.");
      }
      if (text === null || text === undefined) return { ok: true, profile: createProfile(now()), found: false };
      try {
        const parsed = JSON.parse(text);
        if (parsed && parsed.kind === "profile") return { ok: true, profile: sanitizeProfile(parsed.data, now()), found: true };
      } catch (e) {
        /* falls through to the damaged case */
      }
      return fail("corrupt", "The saved profile is damaged.");
    },

    async saveProfile(profile) {
      const clean = sanitizeProfile(profile, now());
      try {
        await backend.set(PROFILE_KEY, JSON.stringify({ format: FORMAT, version: VERSION, kind: "profile", savedAt: now(), data: clean }));
      } catch (e) {
        const code = storageErrorCode(e);
        return fail(code, code === "quota" ? "The browser has no room left to save." : "The browser did not allow saving.");
      }
      return { ok: true, profile: clean };
    },

    // Read, change and write the profile: await saves.updateProfile((p) => unlock(p, "x")).
    async updateProfile(change) {
      const current = await this.loadProfile();
      const next = sanitizeProfile(change(current), now());
      const res = await this.saveProfile(next);
      return res.ok ? { ok: true, profile: res.profile } : res;
    },

    // Removes everything this game stored: every save, the profile and the
    // slot list. For "forget this device" (for example when signing out on a
    // shared computer). Returns { ok, removed }.
    async clearAll() {
      let removed = 0;
      try {
        for (const key of await backend.keys(`${appId}:`)) {
          await backend.remove(key);
          removed++;
        }
      } catch (e) {
        return fail("unavailable", "The browser did not allow deleting the data.");
      }
      return { ok: true, removed };
    },

    // ----- backup and moving between devices -----
    // what: "profile" or a slot name. Returns { ok, text } (JSON text).
    async exportData(what) {
      if (what === "profile") {
        const profile = await this.loadProfile();
        return { ok: true, text: JSON.stringify({ format: FORMAT, version: VERSION, kind: "profile", savedAt: now(), data: profile }) };
      }
      if (!isValidSlot(what)) return fail("bad_slot", "That slot name is not allowed.");
      const text = await backend.get(keyOf(what));
      return text ? { ok: true, text } : fail("not_found", "There is no save in that slot.");
    },

    // Imports exported text. A profile is MERGED into the current one; a game
    // goes into options.slot (required for games). Nothing is imported unless
    // it passes the same checks as loading.
    async importData(text, options = {}) {
      const parsed = parseRecordAny(text);
      if (!parsed.ok) return parsed;
      const { record } = parsed;
      if (record.kind === "profile") {
        const merged = await this.updateProfile((p) => mergeProfiles(p, record.data));
        return merged.ok ? { ok: true, kind: "profile", profile: merged.profile } : merged;
      }
      if (!isValidSlot(options.slot)) return fail("bad_slot", "Choose a slot to import the game into.");
      const res = await this.saveGame(options.slot, record.data);
      return res.ok ? { ok: true, kind: "game", meta: res.meta } : res;
    },
  };

  function parseRecordAny(text) {
    let record;
    try {
      record = JSON.parse(text);
    } catch (e) {
      return fail("corrupt", "That text is not a save.");
    }
    if (!record || record.format !== FORMAT || !["game", "profile"].includes(record.kind)) return fail("corrupt", "That is not a save of this game.");
    if (!Number.isInteger(record.version) || record.version > VERSION) return fail("unsupported_version", "This save was made by a newer version of the game.");
    return { ok: true, record };
  }
}

// ---------------------------------------------------------------
// Self test (async: await saveDataSelfTest() in the browser console)
// ---------------------------------------------------------------

import { generateWorldBattle } from "./mapGenerator.js";
import { createGame, beginTurn, runAiBattles } from "./turnResolver.js";
import { planOrders } from "./overworldAI.js";
import { placeArmy } from "./overworld.js";

export async function saveDataSelfTest() {
  const eq = (actual, expected, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`saveDataSelfTest "${label}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  };
  const playOut = (g) => {
    let cur = g;
    for (let i = 0; i < 50 && cur.resolution; i++) cur = runAiBattles(cur, ["p1", "ai", "monsters"]).game;
    return cur;
  };
  const aiGame = (seed = "sd") => createGame({ map: generateWorldBattle({ seed, mode: "ai", players: [{ ownerId: "p1" }] }) });
  let clock = 1_000_000;
  const now = () => clock;

  // --- Backends ---
  const mem = createMemoryBackend();
  await mem.set("a:1", "x");
  await mem.set("a:2", "y");
  await mem.set("b:1", "z");
  eq([await mem.get("a:1"), await mem.get("nope"), await mem.keys("a:")], ["x", null, ["a:1", "a:2"]], "memory backend");
  await mem.remove("a:1");
  eq(await mem.keys("a:"), ["a:2"], "memory remove");

  const fakeStorage = (limit = Infinity, blocked = false) => {
    const m = new Map();
    const size = () => [...m.entries()].reduce((n, [k, v]) => n + k.length + v.length, 0);
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => {
        if (blocked) throw Object.assign(new Error("blocked"), { name: "SecurityError" });
        if (size() + k.length + String(v).length > limit) throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
        m.set(k, String(v));
      },
      removeItem: (k) => m.delete(k),
      key: (i) => [...m.keys()][i] ?? null,
      get length() {
        return m.size;
      },
    };
  };
  const ls = createLocalStorageBackend(fakeStorage());
  await ls.set("k", "v");
  eq([ls.persistent, await ls.get("k"), await ls.keys("")], [true, "v", ["k"]], "localStorage backend");
  eq(createLocalStorageBackend(fakeStorage(Infinity, true)), null, "blocked storage is detected");
  eq(createBestBackend({ localStorage: fakeStorage(Infinity, true) }).name, "memory", "falls back to memory");
  eq(createBestBackend({ localStorage: fakeStorage() }).name, "localStorage", "uses localStorage when it works");

  // --- Validation ---
  const g = aiGame();
  eq(validateGame(g), [], "a new game is valid");
  eq(validateGame(null).length > 0, true, "null is not a game");
  eq(validateGame({ ...g, seed: undefined }).length > 0, true, "missing seed");
  eq(validateGame({ ...g, turn: 0 }).length > 0, true, "bad turn");
  eq(validateGame({ ...g, armies: g.armies.concat([g.armies[0]]) }).length > 0, true, "duplicate army");
  eq(validateGame({ ...g, world: { ...g.world, armies: g.world.armies.slice(1) } }).length > 0, true, "map and armies disagree");
  eq(validateGame({ ...g, economies: { p1: { gold: -5, debt: 0 } } }).length > 0, true, "negative gold");
  eq(validateGame({ ...g, villages: [{ id: "v" }] }).length > 0, true, "bad village");
  eq(validateGame({ ...g, resolution: { stage: "nonsense" } }).length > 0, true, "bad turn stage");
  eq(validateGame({ ...g, armies: [{ ...g.armies[0], stacks: [{ ...g.armies[0].stacks[0], count: 0 }] }].concat(g.armies.slice(1)) }).length > 0, true, "a stack with no units");
  eq(validateGame({ ...g, armies: "nope" }).length > 0, true, "armies must be a list");

  // A battle in the middle of a turn
  const A = g.armies.find((a) => a.ownerId === "p1").id;
  const B = g.armies.find((a) => a.ownerId === "ai").id;
  const clash = { ...g, world: placeArmy(placeArmy(g.world, A, 200, 200), B, 260, 200) };
  const started = beginTurn(clash, { p1: [{ type: "move", armyId: A, target: { x: 400, y: 200 } }] });
  const mid = started.game;
  eq([mid.resolution !== null, validateGame(mid)], [true, []], "a game in the middle of a battle is valid");

  // --- Saving and loading ---
  const saves = createSaveManager({ backend: createMemoryBackend(), now });
  eq(saves.persistent, false, "memory saves are not persistent");
  const saved = await saves.saveGame("auto", g);
  eq([saved.ok, saved.meta.turn, saved.meta.armies, saved.meta.villages], [true, 1, 1, 2], "saved");
  const loaded = await saves.loadGame("auto");
  eq(JSON.stringify(loaded.game), JSON.stringify(g), "a loaded game equals the saved one");
  eq((await saves.loadGame("slot2")).code, "not_found", "empty slot");
  eq((await saves.saveGame("Bad Slot!", g)).code, "bad_slot", "bad slot names are refused");
  eq((await saves.saveGame("auto", { ...g, turn: -1 })).code, "invalid_game", "invalid games are not saved");

  // Continuing a loaded game gives exactly the same result (determinism)
  clock += 1000;
  await saves.saveGame("slot1", mid);
  const midLoaded = (await saves.loadGame("slot1")).game;
  eq(JSON.stringify(playOut(midLoaded)), JSON.stringify(playOut(mid)), "a game saved in a battle continues identically");
  eq(JSON.stringify(midLoaded.battles), JSON.stringify(mid.battles), "the battle was saved with its state");

  // --- Slots ---
  clock += 5 * 60 * 1000;
  await saves.saveGame("slot2", g);
  const list = await saves.listGames();
  eq(list.map((m) => m.slot), ["slot2", "slot1", "auto"], "newest first");
  eq(list.find((m) => m.slot === "slot1").inBattle, true, "the list knows which save is mid-battle");
  eq(describeSave(list[0], clock + 2 * 60 * 1000), "Turn 1 · 1 army · 2 villages · 2 min ago", "a slot description");
  eq(describeSave(list.find((m) => m.slot === "slot1"), clock + 3 * 3600 * 1000).includes("in a battle"), true, "mid-battle slots say so");
  await saves.deleteGame("slot2");
  eq((await saves.listGames()).map((m) => m.slot), ["slot1", "auto"], "deleted slots disappear");
  eq((await saves.loadGame("slot2")).code, "not_found", "deleted slot is empty");
  // A missing or stale list is rebuilt from the saves
  await saves.backend.remove(`${SV.APP_ID}:index`);
  eq((await saves.listGames()).map((m) => m.slot).sort(), ["auto", "slot1"], "the list is rebuilt");
  await saves.backend.set(`${SV.APP_ID}:index`, "not json");
  eq((await saves.listGames()).length, 2, "a damaged list is rebuilt");

  // --- Damaged and foreign saves ---
  await saves.backend.set(`${SV.APP_ID}:save:slot3`, "{ this is not json");
  eq((await saves.loadGame("slot3")).code, "corrupt", "damaged text is refused");
  await saves.backend.set(`${SV.APP_ID}:save:slot3`, JSON.stringify({ format: "other", kind: "game" }));
  eq((await saves.loadGame("slot3")).code, "corrupt", "another program's data is refused");
  await saves.backend.set(`${SV.APP_ID}:save:slot3`, JSON.stringify({ format: FORMAT, version: 99, kind: "game", data: g }));
  eq((await saves.loadGame("slot3")).code, "unsupported_version", "a newer save is refused politely");
  await saves.backend.set(`${SV.APP_ID}:save:slot3`, JSON.stringify({ format: FORMAT, version: 1, kind: "game", savedAt: 1, data: { ...g, economies: {} } }));
  const tampered = await saves.loadGame("slot3");
  eq([tampered.code, tampered.problems.length > 0], ["invalid_game", true], "an edited, broken save is refused with reasons");
  await saves.deleteGame("slot3");

  // --- Storage problems never throw ---
  const tiny = createSaveManager({ backend: createLocalStorageBackend(fakeStorage(500)), now });
  eq((await tiny.saveGame("auto", g)).code, "quota", "a full browser is reported");
  const blockedLater = fakeStorage();
  const flaky = createSaveManager({ backend: createLocalStorageBackend(blockedLater), now });
  eq((await flaky.saveGame("auto", g)).ok, true, "saving works at first");
  const realSet = blockedLater.setItem;
  blockedLater.setItem = () => {
    throw Object.assign(new Error("nope"), { name: "SecurityError" });
  };
  eq((await flaky.saveGame("auto", g)).code, "unavailable", "a browser that stops allowing writes is reported");
  blockedLater.setItem = realSet;
  eq((await flaky.loadGame("auto")).ok, true, "the earlier save still loads");

  // --- Trimming replays ---
  let played = aiGame("trim");
  for (let t = 0; t < 12 && !played.over; t++) {
    played = beginTurn(played, planOrders(played, ["p1", "ai"])).game;
    played = playOut(played);
    if (played.lastTurn && Object.keys(played.lastTurn.battles).length > 0) break;
  }
  const full = createSaveManager({ backend: createMemoryBackend(), now, keepReplays: true });
  const trimmed = createSaveManager({ backend: createMemoryBackend(), now, keepReplays: false });
  const sFull = await full.saveGame("auto", played);
  const sTrim = await trimmed.saveGame("auto", played);
  eq(sTrim.meta.bytes <= sFull.meta.bytes, true, "trimmed saves are not bigger");
  const back = (await trimmed.loadGame("auto")).game;
  eq(validateGame(back), [], "a trimmed save is still a valid game");
  eq(back.turn, played.turn, "and keeps the turn");
  if (played.lastTurn && Object.keys(played.lastTurn.battles).length > 0) {
    eq(Object.values(back.lastTurn.battles).every((b) => !b.initial && b.meta), true, "trimmed battles keep only their summary");
  }

  // --- Profile ---
  let p = createProfile(1);
  eq([p.unlocks, p.stats.gamesPlayed], [[], 0], "a new profile is empty");
  p = unlock(p, "unlock_archers", 2);
  eq([p.unlocks, p.updatedAt], [["unlock_archers"], 2], "unlock");
  eq(unlock(p, "unlock_archers", 3), p, "unlocking twice changes nothing");
  eq(hasUnlock(p, "unlock_archers"), true, "hasUnlock");
  p = recordGameResult(p, "won", 4);
  p = recordGameResult(p, "lost", 5);
  eq(p.stats, { gamesPlayed: 2, wins: 1, losses: 1, draws: 0 }, "stats");
  p = completeMission(p, "m1", { stars: 2, turn: 14 }, 6);
  p = completeMission(p, "m1", { stars: 1, turn: 9 }, 7);
  eq(p.campaign.completed.m1, { stars: 2, bestTurn: 9 }, "missions keep the best stars and the fastest turn");
  p = setSetting(p, "sound", false, 8);
  eq(p.settings, { sound: false }, "settings");
  eq(setSetting(p, "x", { nested: 1 }), p, "only simple settings are kept");
  // Garbage is cleaned
  const dirty = sanitizeProfile({ unlocks: ["a", 5, "a", ""], campaign: { completed: { m: { stars: 99, bestTurn: -3 } } }, stats: { wins: "7", gamesPlayed: -1 }, settings: { ok: 1, bad: {} }, evil: true }, 10);
  eq([dirty.unlocks, dirty.campaign.completed, dirty.stats.wins, dirty.stats.gamesPlayed, dirty.settings, "evil" in dirty], [["a"], { m: { stars: 3 } }, 7, 0, { ok: 1 }, false], "sanitizeProfile");
  eq(sanitizeProfile("nonsense", 5).unlocks, [], "nonsense becomes an empty profile");
  // Merging
  const a = completeMission(unlock(recordGameResult(createProfile(1), "won", 10), "u1", 10), "m1", { stars: 1, turn: 20 }, 10);
  const b = completeMission(unlock(recordGameResult(recordGameResult(createProfile(2), "won", 20), "lost", 20), "u2", 20), "m1", { stars: 3, turn: 12 }, 20);
  const m = mergeProfiles(a, b);
  eq([m.unlocks, m.campaign.completed.m1, m.stats.gamesPlayed, m.stats.wins, m.createdAt, m.updatedAt], [["u1", "u2"], { stars: 3, bestTurn: 12 }, 2, 1, 1, 20], "merging keeps the best of both");
  eq(mergeProfiles(a, a).unlocks, a.unlocks, "merging with itself changes nothing");

  // --- Strict profile read ---
  const strict = createSaveManager({ backend: createMemoryBackend(), now });
  eq((await strict.readProfile()).found, false, "no profile yet: found is false");
  await strict.saveProfile(unlock(createProfile(1), "u", 2));
  eq([(await strict.readProfile()).found, (await strict.readProfile()).profile.unlocks], [true, ["u"]], "a saved profile is found");
  await strict.backend.set(`${SV.APP_ID}:profile`, "garbage");
  eq((await strict.readProfile()).code, "corrupt", "a damaged profile is reported");
  const broken = createSaveManager({ backend: { name: "x", persistent: true, async get() { throw new Error("offline"); }, async set() {}, async remove() {}, async keys() { return []; } }, now });
  eq((await broken.readProfile()).code, "unavailable", "an unreadable store is reported, not treated as empty");

  // --- Profile in storage ---
  const ps = createSaveManager({ backend: createMemoryBackend(), now });
  eq((await ps.loadProfile()).unlocks, [], "no profile yet");
  const upd = await ps.updateProfile((x) => unlock(x, "unlock_archers", now()));
  eq(upd.ok, true, "profile updated");
  eq((await ps.loadProfile()).unlocks, ["unlock_archers"], "and it persists");
  await ps.backend.set(`${SV.APP_ID}:profile`, "garbage");
  eq((await ps.loadProfile()).unlocks, [], "a damaged profile starts again instead of blocking the game");

  // --- Forgetting everything ---
  const wipe = createSaveManager({ backend: createMemoryBackend(), now });
  await wipe.saveGame("auto", g);
  await wipe.updateProfile((x) => unlock(x, "u", now()));
  await wipe.backend.set("other-app:keep", "me");
  const cleared = await wipe.clearAll();
  eq([cleared.ok, cleared.removed >= 3], [true, true], "clearAll removes this game's data");
  eq([(await wipe.listGames()).length, (await wipe.loadProfile()).unlocks, await wipe.backend.get("other-app:keep")], [0, [], "me"], "and nothing else");

  // --- Export and import ---
  const src = createSaveManager({ backend: createMemoryBackend(), now });
  await src.saveGame("slot1", mid);
  await src.updateProfile((x) => unlock(x, "unlock_archers", now()));
  const exGame = await src.exportData("slot1");
  const exProfile = await src.exportData("profile");
  eq([exGame.ok, exProfile.ok], [true, true], "exported");
  const dst = createSaveManager({ backend: createMemoryBackend(), now });
  eq((await dst.importData(exGame.text)).code, "bad_slot", "a game needs a slot");
  const imp = await dst.importData(exGame.text, { slot: "slot2" });
  eq([imp.ok, imp.kind], [true, "game"], "game imported");
  eq(JSON.stringify((await dst.loadGame("slot2")).game), JSON.stringify(mid), "and identical");
  await dst.updateProfile((x) => unlock(x, "unlock_other", now()));
  const impP = await dst.importData(exProfile.text);
  eq(impP.profile.unlocks, ["unlock_archers", "unlock_other"], "an imported profile is merged, nothing is lost");
  eq((await dst.importData("not a save")).code, "corrupt", "nonsense is refused");
  eq((await dst.importData(JSON.stringify({ format: FORMAT, version: 1, kind: "game", data: { turn: 1 } }), { slot: "slot1" })).code, "invalid_game", "an invalid game is refused on import");
  eq((await dst.exportData("slot3")).code, "not_found", "nothing to export");

  return true;
}

export default {
  FORMAT,
  VERSION,
  isValidSlot,
  createMemoryBackend,
  createLocalStorageBackend,
  createBestBackend,
  validateGame,
  compactGame,
  buildMeta,
  describeSave,
  createProfile,
  sanitizeProfile,
  unlock,
  hasUnlock,
  recordGameResult,
  completeMission,
  setSetting,
  mergeProfiles,
  createSaveManager,
  saveDataSelfTest,
};
