// matchSync.js
// Online World Battle vs Players. Players meet in a lobby, then every action of
// the match is an EVENT in one ordered list stored in Firestore. Every player's
// browser replays that list with the same deterministic game code
// (turnResolver.js), so all of them hold the exact same game without anything
// else being copied between them.
//
// ---------------------------------------------------------------
// THE IDEA
// ---------------------------------------------------------------
//  ONE ORDER FOR EVERYONE. Each event is written in a transaction that gives it
//    the next sequence number (0, 1, 2, ...). Everyone applies events in that
//    order, so there is never an argument about what happened first.
//
//  HIDDEN ORDERS. A turn is planned in secret. Each player first COMMITS: they
//    publish a fingerprint (SHA-256) of their orders plus a random salt. Only
//    when every player has committed does anyone REVEAL (publish the orders and
//    the salt). A reveal is accepted only if it matches the commit, so nobody can
//    change their orders after seeing the others', and nobody can see the
//    others' orders early. When every reveal is in, every client resolves the
//    turn by itself.
//
//  BATTLES. Every action a player takes in a battle is an event. What the AI
//    does (enemy units, monsters, AI players) is never sent: every client
//    computes it, identically.
//
//  DISCONNECTS. If a player does nothing for too long, another player can write
//    a TAKEOVER event: the AI plays for them from then on. It only counts if the
//    server-stamped time in the log shows the timer really ran out (the turn
//    timer while planning; the battle timer in a battle), so nobody can take
//    over a player who is still within their time. The player takes control back
//    with a RELEASE event, which this client writes by itself as soon as it
//    sees it was taken over.
//
//  CHECKING. After every turn each client publishes a fingerprint of its whole
//    game. A client whose game differs shows up as a desync.
//
//  RESIGNING. A player can give up: their armies vanish and their villages become
//    neutral (after the current battles, if any).
//
// ---------------------------------------------------------------
// THE PARTS OF THIS FILE
// ---------------------------------------------------------------
//  1. Helpers: sha256, canonicalJson.
//  2. The REDUCER (createMatchState, applyEvent): pure and deterministic. No
//     network. Given the same events it always gives the same game.
//  3. The LOBBY (createMatch, joinMatch, leaveMatch, startMatch).
//  4. The CLIENT (createMatchClient): connects the lobby, the event list and the
//     reducer, and runs the protocol (commit, reveal, takeover, release, checks).
//  5. The security RULES for the matches (MATCH_RULES, and the complete file in
//     FIRESTORE_RULES_WITH_MATCHES).
//
// FIRESTORE LAYOUT
//   matches/{code}            the lobby and match settings (code = 6 characters)
//   matches/{code}/events/{n} the event list: { seq, kind, owner, by, at, data }
//
// KNOWN LIMITS (version 1)
//   - Unlocks are reported by each player when they join; nothing checks them.
//   - The lobby rules let anyone who knows the code join (that is the point) and
//     are not strict about who edits the player list before the game starts.
//   - Resigning during a battle waits until the turn ends.
//   - A player who closes the tab while committed can only reveal again if the
//     browser kept their pending orders (pendingStore); otherwise they time out.
//   - Nothing here has run against a real Firestore: it is tested against an
//     in-memory stand-in that shares the behavior this code depends on. The
//     RULES in particular must be tried in the Firebase Rules Playground.

import { CONFIG } from "./config.js";
import { generateWorldBattle } from "./mapGenerator.js";
import { createGame, beginTurn, runAiBattles, submitBattleAction, resignOwner } from "./turnResolver.js";
import { planOrders } from "./overworldAI.js";
import { MONSTER_OWNER } from "./monsters.js";
import { getActiveUnit } from "./battleGrid.js";
import { explainFirebaseError, FIRESTORE_RULES } from "./firebase.js";

export const MATCH_VERSION = 1;
const TURN_TIMER_MS = CONFIG.TURNS.TURN_TIMER_SECONDS * 1000;
const BATTLE_TIMER_MS = CONFIG.TURNS.BATTLE_TURN_TIMER_SECONDS * 1000;
const MAX_PLAYERS = CONFIG.NETWORK.MAX_PLAYERS;
const SLOTS = ["p1", "p2", "p3", "p4"].slice(0, MAX_PLAYERS);
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const fail = (code, reason, extra = {}) => ({ ok: false, code, reason, ...extra });

// ---------------------------------------------------------------
// 1. Helpers
// ---------------------------------------------------------------

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const rotr = (x, n) => (x >>> n) | (x << (32 - n));

// SHA-256 of a text, as 64 hex characters. Written out here (not the browser's
// async crypto) so that the reducer can stay synchronous and identical everywhere.
export function sha256(text) {
  const bytes = new TextEncoder().encode(text);
  const len = bytes.length;
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor((len * 8) / 0x100000000));
  view.setUint32(padded.length - 4, (len * 8) >>> 0);
  const h = H0.slice();
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  return h.map((x) => x.toString(16).padStart(8, "0")).join("");
}

// JSON with sorted keys and without undefined values, so the same data always
// gives the same text (and so the same hash) wherever it was made.
export function canonicalJson(v) {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(v)
    .filter((k) => v[k] !== undefined && typeof v[k] !== "function")
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
}

export function randomHex(bytes = 8) {
  const a = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function makeCode() {
  const a = new Uint8Array(6);
  globalThis.crypto.getRandomValues(a);
  return [...a].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

// A Firestore timestamp (or a plain number) as milliseconds.
export function toMillis(t) {
  if (t === null || t === undefined) return null;
  if (typeof t === "number") return t;
  if (typeof t.toMillis === "function") return t.toMillis();
  if (typeof t.seconds === "number") return t.seconds * 1000 + Math.floor((t.nanoseconds || 0) / 1e6);
  return null;
}

// ---------------------------------------------------------------
// 2. The reducer (pure)
// ---------------------------------------------------------------
// state = {
//   version, config, game, nextSeq,
//   takenOver, takeoverCount, resigned, resignQueue,
//   plan: { turn, commits, reveals, startedAt },
//   battleAt, battleN,   time of the last progress of each pending battle, and
//                        how many actions it had then (any progress, human or AI,
//                        restarts the battle's idle timer)
//   releaseQueue,        players who came back too late for this turn: they
//                        return at the start of the next one
//   fingerprints, checks, desync,
//   rejected,            the last events that were ignored, and why
//   lastAt, turnsCompleted
// }
// event = { seq, kind, owner, by, at, data }  (data is JSON text)
// kinds: commit, reveal, battle, takeover, release, resign, check

const isAiControlled = (s, owner) => {
  const p = s.config.players.find((x) => x.ownerId === owner);
  return !p || p.isAI || s.takenOver.includes(owner);
};
const isAlive = (s, owner) => !s.game.eliminated.includes(owner) && !s.resigned.includes(owner);

// The human players whose orders the turn is waiting for.
export function requiredOwners(s) {
  return s.config.players.filter((p) => !isAiControlled(s, p.ownerId) && isAlive(s, p.ownerId)).map((p) => p.ownerId);
}

function aiOwners(s) {
  return s.config.players.filter((p) => isAiControlled(s, p.ownerId) && isAlive(s, p.ownerId)).map((p) => p.ownerId);
}

export function planningDeadline(s) {
  return s.plan.startedAt + TURN_TIMER_MS;
}

export function battleDeadline(s, battleId) {
  return (s.battleAt[battleId] ?? s.lastAt) + BATTLE_TIMER_MS;
}

function pendingBattles(s) {
  return Object.values(s.game.battles).filter((b) => !b.done);
}

function trackBattles(s, at) {
  const battleAt = { ...s.battleAt };
  const battleN = { ...s.battleN };
  for (const b of pendingBattles(s)) {
    const n = b.actions.length;
    if (!(b.id in battleAt) || battleN[b.id] !== n) {
      battleAt[b.id] = at;
      battleN[b.id] = n;
    }
  }
  return { ...s, battleAt, battleN };
}

function reject(s, event, reason) {
  return { ...s, rejected: [...s.rejected.slice(-49), { seq: event.seq, kind: event.kind, owner: event.owner, reason }] };
}

// A turn has finished: remember its fingerprint, apply queued resignations and
// open the planning of the next turn.
function onTurnCompleted(s, at) {
  let g = s.game;
  const finished = g.turn - 1;
  const fingerprint = sha256(canonicalJson(g));
  const resigned = [...s.resigned];
  for (const o of s.resignQueue) {
    if (resigned.includes(o)) continue;
    const r = resignOwner(g, o);
    if (r.ok) {
      g = r.game;
      resigned.push(o);
    }
  }
  return {
    ...s,
    game: g,
    resigned,
    resignQueue: [],
    // Players who came back too late for the turn that just ended return now.
    takenOver: s.takenOver.filter((o) => !s.releaseQueue.includes(o)),
    releaseQueue: [],
    plan: { turn: g.turn, commits: {}, reveals: {}, startedAt: at },
    battleAt: {},
    battleN: {},
    fingerprints: { ...s.fingerprints, [finished]: fingerprint },
    turnsCompleted: s.turnsCompleted + 1,
  };
}

// Plays everything that can be played without a human: the AI's battle moves,
// and the start of the turn once every required player has revealed.
function advance(state, at) {
  let s = state;
  for (let i = 0; i < 300; i++) {
    const g = s.game;
    if (g.over) break;
    if (g.resolution) {
      const res = runAiBattles(g, [...aiOwners(s), MONSTER_OWNER]);
      s = trackBattles({ ...s, game: res.game }, at);
      if (res.game.resolution) break; // waiting for a human's battle action
      s = onTurnCompleted(s, at);
      continue;
    }
    // The turn may have been completed inside the event that was just applied
    // (the last battle action finishes it). Then the plan is still last turn's:
    // close it out before anything else, or its orders would be played again.
    if (s.plan.turn !== g.turn) {
      s = onTurnCompleted(s, at);
      continue;
    }
    const req = requiredOwners(s);
    if (req.length === 0 || !req.every((o) => s.plan.reveals[o])) break;
    const orders = {};
    for (const o of req) orders[o] = s.plan.reveals[o].orders;
    Object.assign(orders, planOrders(g, aiOwners(s)));
    const res = beginTurn(g, orders);
    if (!res.ok) {
      s = reject(s, { seq: -1, kind: "begin", owner: "" }, `begin_failed:${res.code}`);
      break;
    }
    s = trackBattles({ ...s, game: res.game }, at);
    if (!res.game.resolution) s = onTurnCompleted(s, at);
  }
  return s;
}

// Builds the starting state of a match from its configuration:
//   { seed, layout, startedAt (ms), players: [{ ownerId, isAI, uid, name, unlocks }] }
export function createMatchState(config) {
  const players = config.players;
  const map = generateWorldBattle({
    seed: config.seed,
    mode: "pvp",
    layout: config.layout,
    players: players.map((p) => ({ ownerId: p.ownerId, isAI: !!p.isAI })),
  });
  const unlocked = Object.fromEntries(players.map((p) => [p.ownerId, p.unlocks || []]));
  const game = createGame({ map, unlocked });
  const s = {
    version: MATCH_VERSION,
    config,
    game,
    nextSeq: 0,
    takenOver: [],
    takeoverCount: {},
    resigned: [],
    resignQueue: [],
    plan: { turn: game.turn, commits: {}, reveals: {}, startedAt: config.startedAt },
    battleAt: {},
    battleN: {},
    releaseQueue: [],
    fingerprints: {},
    checks: {},
    desync: null,
    rejected: [],
    lastAt: config.startedAt,
    turnsCompleted: 0,
  };
  return advance(s, config.startedAt);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return undefined;
  }
}

// Applies the next event (event.seq must equal state.nextSeq). Events that are
// not valid are ignored, the same way on every client, and noted in
// state.rejected.
export function applyEvent(state, event) {
  if (event.seq !== state.nextSeq) return reject(state, event, "out_of_order");
  let s = { ...state, nextSeq: state.nextSeq + 1, lastAt: event.at };
  const data = parseJson(event.data || "{}");
  if (!data || typeof data !== "object") return reject(s, event, "bad_data");
  const players = s.config.players;
  const uidOf = (o) => {
    const p = players.find((x) => x.ownerId === o);
    return p && !p.isAI ? p.uid : null;
  };
  const author = (o) => !!uidOf(o) && uidOf(o) === event.by;
  const g = s.game;
  if (g.over && event.kind !== "check") return reject(s, event, "game_over");

  switch (event.kind) {
    case "commit": {
      if (!author(event.owner)) return reject(s, event, "not_author");
      if (data.turn !== g.turn || g.resolution) return reject(s, event, "wrong_phase");
      if (!requiredOwners(s).includes(event.owner)) return reject(s, event, "not_required");
      if (s.plan.commits[event.owner]) return reject(s, event, "already_committed");
      if (typeof data.hash !== "string" || !/^[0-9a-f]{64}$/.test(data.hash)) return reject(s, event, "bad_hash");
      s = { ...s, plan: { ...s.plan, commits: { ...s.plan.commits, [event.owner]: data.hash } } };
      return advance(s, event.at);
    }

    case "reveal": {
      if (!author(event.owner)) return reject(s, event, "not_author");
      if (data.turn !== g.turn || g.resolution) return reject(s, event, "wrong_phase");
      const commit = s.plan.commits[event.owner];
      if (!commit) return reject(s, event, "no_commit");
      if (s.plan.reveals[event.owner]) return reject(s, event, "already_revealed");
      const orders = typeof data.orders === "string" ? parseJson(data.orders) : undefined;
      if (!Array.isArray(orders) || orders.length > 200 || orders.some((o) => !o || typeof o !== "object")) return reject(s, event, "bad_orders");
      if (sha256(canonicalJson(orders) + String(data.salt)) !== commit) return reject(s, event, "hash_mismatch");
      s = { ...s, plan: { ...s.plan, reveals: { ...s.plan.reveals, [event.owner]: { orders } } } };
      return advance(s, event.at);
    }

    case "battle": {
      if (!author(event.owner)) return reject(s, event, "not_author");
      if (!g.resolution) return reject(s, event, "wrong_phase");
      const action = typeof data.action === "string" ? parseJson(data.action) : undefined;
      if (!action || typeof action !== "object") return reject(s, event, "bad_action");
      const battle = g.battles[data.battleId];
      if (!battle || battle.done) return reject(s, event, "no_such_battle");
      const res = submitBattleAction(g, data.battleId, action, event.owner);
      if (!res.ok) return reject(s, event, `illegal_action:${res.code}`);
      s = { ...s, game: res.game, battleAt: { ...s.battleAt, [data.battleId]: event.at } };
      return advance(s, event.at);
    }

    case "takeover": {
      const subject = data.subject;
      const sp = players.find((p) => p.ownerId === subject);
      if (!sp || sp.isAI) return reject(s, event, "bad_subject");
      if (s.takenOver.includes(subject) || !isAlive(s, subject)) return reject(s, event, "already_ai");
      if (!players.some((p) => !p.isAI && p.uid === event.by)) return reject(s, event, "not_a_player");
      let valid;
      if (!g.resolution) {
        // Planning: the turn timer must have run out and the player not have revealed.
        valid = TURN_TIMER_MS > 0 && !s.plan.reveals[subject] && event.at >= planningDeadline(s);
      } else {
        // Battle: one of the player's units is up, and the battle timer ran out.
        valid =
          BATTLE_TIMER_MS > 0 &&
          pendingBattles(s).some((b) => {
            const a = getActiveUnit(b.state);
            return !!a && a.ownerId === subject && event.at >= battleDeadline(s, b.id);
          });
      }
      if (!valid) return reject(s, event, "too_early");
      s = { ...s, takenOver: [...s.takenOver, subject], takeoverCount: { ...s.takeoverCount, [subject]: (s.takeoverCount[subject] || 0) + 1 } };
      return advance(s, event.at);
    }

    case "release": {
      if (!author(event.owner)) return reject(s, event, "not_author");
      if (!s.takenOver.includes(event.owner) || s.resignQueue.includes(event.owner)) return reject(s, event, "not_taken_over");
      if (s.releaseQueue.includes(event.owner)) return reject(s, event, "already_released");
      const free = s.takenOver.filter((o) => o !== event.owner);
      if (g.resolution) {
        // In a battle: control returns at once, and every battle's idle timer restarts.
        const battleAt = { ...s.battleAt };
        for (const b of pendingBattles(s)) battleAt[b.id] = event.at;
        s = { ...s, takenOver: free, battleAt };
      } else if (event.at < planningDeadline(s) && !s.plan.reveals[event.owner]) {
        // Planning, and still within the turn's time: the player joins it.
        s = { ...s, takenOver: free };
      } else {
        // Too late for this turn (the AI plans it): back at the start of the next one.
        s = { ...s, releaseQueue: [...s.releaseQueue, event.owner] };
      }
      return advance(s, event.at);
    }

    case "resign": {
      if (!author(event.owner)) return reject(s, event, "not_author");
      if (s.resigned.includes(event.owner) || s.resignQueue.includes(event.owner) || !isAlive(s, event.owner)) return reject(s, event, "already_out");
      if (g.resolution) {
        // In the middle of a turn: the AI finishes their battles, and they leave when the turn ends.
        s = { ...s, resignQueue: [...s.resignQueue, event.owner], takenOver: s.takenOver.includes(event.owner) ? s.takenOver : [...s.takenOver, event.owner] };
        return advance(s, event.at);
      }
      const res = resignOwner(g, event.owner);
      if (!res.ok) return reject(s, event, `resign_failed:${res.code}`);
      const { [event.owner]: _c, ...commits } = s.plan.commits;
      const { [event.owner]: _r, ...reveals } = s.plan.reveals;
      s = { ...s, game: res.game, resigned: [...s.resigned, event.owner], plan: { ...s.plan, commits, reveals } };
      return advance(s, event.at);
    }

    case "check": {
      if (!author(event.owner)) return reject(s, event, "not_author");
      const mine = s.fingerprints[data.turn];
      if (mine === undefined) return reject(s, event, "unknown_turn");
      if (data.hash === mine) return { ...s, checks: { ...s.checks, [data.turn]: { ...(s.checks[data.turn] || {}), [event.owner]: true } } };
      return { ...s, desync: s.desync || { turn: data.turn, owner: event.owner, seq: event.seq } };
    }

    default:
      return reject(s, event, "unknown_kind");
  }
}

// ---------------------------------------------------------------
// 3. The lobby
// ---------------------------------------------------------------

async function db(fb) {
  await fb.init();
  return { db: fb.sdk.db, f: fb.sdk.fsMod };
}

function fromError(e) {
  const x = explainFirebaseError(e);
  return fail(x.code, x.message, { hint: x.hint, retryable: x.retryable });
}

// Opens a new lobby with you as player 1. Returns { ok, code, ownerId }.
//   settings: { seed, layout, maxPlayers (2..4), aiFill (fill empty places with AI players) }
export async function createMatch({ fb, uid, name = "Player", unlocks = [], settings = {} }) {
  try {
    const { db: d, f } = await db(fb);
    const s = {
      seed: String(settings.seed ?? randomHex(6)),
      layout: settings.layout === "irregular" ? "irregular" : "ring",
      maxPlayers: Math.min(MAX_PLAYERS, Math.max(2, Math.floor(settings.maxPlayers ?? 2))),
      aiFill: !!settings.aiFill,
    };
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = makeCode();
      const ref = f.doc(d, "matches", code);
      const created = await f.runTransaction(d, async (tx) => {
        if ((await tx.get(ref)).exists()) return false;
        tx.set(ref, {
          version: MATCH_VERSION,
          hostUid: uid,
          status: "lobby",
          createdAt: f.serverTimestamp(),
          startedAt: null,
          settings: s,
          players: { p1: { uid, name, unlocks } },
          uids: { p1: uid },
          config: null,
          eventCount: 0,
          winner: null,
        });
        return true;
      });
      if (created) return { ok: true, code, ownerId: "p1", settings: s };
    }
    return fail("no_code", "Could not find a free match code. Try again.");
  } catch (e) {
    return fromError(e);
  }
}

// Joins a lobby by its code. Joining again with the same account returns the
// same place. Returns { ok, ownerId }.
export async function joinMatch({ fb, uid, code, name = "Player", unlocks = [] }) {
  try {
    const { db: d, f } = await db(fb);
    const ref = f.doc(d, "matches", code);
    return await f.runTransaction(d, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return fail("not_found", "There is no match with that code.");
      const m = snap.data();
      const existing = Object.entries(m.uids).find(([, u]) => u === uid);
      if (existing) return { ok: true, ownerId: existing[0], rejoined: true };
      if (m.status !== "lobby") return fail("started", "That match has already started.");
      const slot = SLOTS.slice(0, m.settings.maxPlayers).find((o) => !m.players[o]);
      if (!slot) return fail("full", "That match is full.");
      tx.update(ref, { players: { ...m.players, [slot]: { uid, name, unlocks } }, uids: { ...m.uids, [slot]: uid } });
      return { ok: true, ownerId: slot };
    });
  } catch (e) {
    return fromError(e);
  }
}

// Leaves a lobby. If the host leaves, the lobby is cancelled.
export async function leaveMatch({ fb, uid, code }) {
  try {
    const { db: d, f } = await db(fb);
    const ref = f.doc(d, "matches", code);
    return await f.runTransaction(d, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return fail("not_found", "There is no match with that code.");
      const m = snap.data();
      if (m.status !== "lobby") return fail("started", "The match has already started.");
      if (m.hostUid === uid) {
        tx.update(ref, { status: "cancelled" });
        return { ok: true, cancelled: true };
      }
      const slot = Object.entries(m.uids).find(([, u]) => u === uid);
      if (!slot) return fail("not_in_match", "You are not in that match.");
      const { [slot[0]]: _p, ...players } = m.players;
      const { [slot[0]]: _u, ...uids } = m.uids;
      tx.update(ref, { players, uids });
      return { ok: true };
    });
  } catch (e) {
    return fromError(e);
  }
}

// The configuration the match is played with, from the lobby: the human
// players in slot order, then AI players if aiFill is on.
export function buildConfig(m) {
  const players = Object.entries(m.players)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([ownerId, p]) => ({ ownerId, isAI: false, uid: p.uid, name: p.name, unlocks: p.unlocks || [] }));
  if (m.settings.aiFill) {
    for (let n = 1; players.length < m.settings.maxPlayers; n++) players.push({ ownerId: `ai${n}`, isAI: true, uid: null, name: `AI ${n}`, unlocks: [] });
  }
  return { version: MATCH_VERSION, seed: m.settings.seed, layout: m.settings.layout, players };
}

// The host starts the match. Needs two or more players (AI players count when
// aiFill is on). Returns { ok }.
export async function startMatch({ fb, uid, code }) {
  try {
    const { db: d, f } = await db(fb);
    const ref = f.doc(d, "matches", code);
    return await f.runTransaction(d, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return fail("not_found", "There is no match with that code.");
      const m = snap.data();
      if (m.hostUid !== uid) return fail("not_host", "Only the player who made the match can start it.");
      if (m.status !== "lobby") return fail("started", "The match has already started.");
      const config = buildConfig(m);
      if (config.players.length < 2) return fail("need_players", "At least two players are needed.");
      tx.update(ref, { status: "playing", config, startedAt: f.serverTimestamp() });
      return { ok: true };
    });
  } catch (e) {
    return fromError(e);
  }
}

// ---------------------------------------------------------------
// 4. The client
// ---------------------------------------------------------------

// fb           a firebase.js controller; the player must be signed in (ensureUser)
// uid          this player's Firebase user id
// pendingStore optional { get(key), set(key, text), remove(key) } (a saveData
//              backend works) that keeps committed-but-not-yet-revealed orders
//              across a page reload
// now          the local clock in ms (replaceable for tests)
// autoRelease  take control back by itself after an AI takeover (default true)
export function createMatchClient({ fb, uid, name = "Player", unlocks = [], pendingStore = null, now = () => Date.now(), autoRelease = true }) {
  let code = null;
  let match = null;
  let state = null;
  let unsubs = [];
  const inbox = new Map(); // events received but not applied yet, by seq
  const sent = new Set(); // automatic writes already made
  const listeners = new Set();
  let offset = 0;
  let haveOffset = false;
  let lastError = null;
  let chain = Promise.resolve();
  let pending = null; // { turn, orders, salt }: this turn's committed orders
  let overMarked = false;

  const myOwner = () => {
    if (state) {
      const p = state.config.players.find((x) => !x.isAI && x.uid === uid);
      return p ? p.ownerId : null;
    }
    if (match && match.uids) {
      const e = Object.entries(match.uids).find(([, u]) => u === uid);
      return e ? e[0] : null;
    }
    return null;
  };
  const pendingKey = (c, o) => `mp:${c}:${o}`;

  function serverNow() {
    if (haveOffset) return now() + offset;
    const started = match && toMillis(match.startedAt);
    return started ?? now();
  }

  // ----- the view the screens use -----
  function getView() {
    const base = { code, uid, phase: "closed", lobby: null, error: lastError, myOwnerId: null };
    if (!match) return base;
    const lobby = {
      status: match.status,
      hostUid: match.hostUid,
      isHost: match.hostUid === uid,
      settings: match.settings,
      players: Object.entries(match.players || {})
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([ownerId, p]) => ({ ownerId, name: p.name, uid: p.uid, isMe: p.uid === uid })),
    };
    if (match.status === "lobby") return { ...base, phase: "lobby", lobby, myOwnerId: myOwner() };
    if (match.status === "cancelled") return { ...base, phase: "cancelled", lobby };
    if (!state) return { ...base, phase: "starting", lobby };
    const g = state.game;
    const me = myOwner();
    const req = requiredOwners(state);
    let myState = "spectating";
    if (me) {
      if (g.over) myState = "over";
      else if (g.resolution) myState = "battles";
      else if (!req.includes(me)) myState = state.resigned.includes(me) || g.eliminated.includes(me) ? "out" : "ai";
      else myState = !state.plan.commits[me] ? "planning" : !state.plan.reveals[me] ? "committed" : "revealed";
    }
    return {
      ...base,
      phase: g.over ? "over" : "playing",
      lobby,
      myOwnerId: me,
      myState,
      game: g,
      players: state.config.players,
      required: req,
      // Who the turn is waiting for: first whoever has not committed, then whoever has not revealed.
      waitingFor: g.resolution ? [] : req.filter((o) => !state.plan.commits[o]).length > 0 ? req.filter((o) => !state.plan.commits[o]) : req.filter((o) => !state.plan.reveals[o]),
      takenOver: state.takenOver,
      resigned: state.resigned,
      planningEndsAt: planningDeadline(state),
      serverNow: serverNow(),
      desync: state.desync,
      ignoredEvents: state.rejected.length,
      eventCount: state.nextSeq,
    };
  }

  function emit() {
    const view = getView();
    for (const l of [...listeners]) {
      try {
        l(view);
      } catch (e) {
        /* a broken listener must not break the game */
      }
    }
  }

  // ----- writing events -----
  function enqueue(fn) {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  }

  // Adds one event to the list, in a transaction that gives it the next
  // sequence number. If another player wrote at the same moment, the
  // transaction simply runs again.
  function append(kind, data, owner) {
    return enqueue(async () => {
      if (!code) return fail("not_open", "No match is open.");
      try {
        const { db: d, f } = await db(fb);
        const mref = f.doc(d, "matches", code);
        await f.runTransaction(d, async (tx) => {
          const snap = await tx.get(mref);
          const n = snap.data().eventCount;
          tx.set(f.doc(d, "matches", code, "events", String(n)), {
            seq: n,
            kind,
            owner: owner ?? myOwner() ?? "",
            by: uid,
            at: f.serverTimestamp(),
            data: JSON.stringify(data),
          });
          tx.update(mref, { eventCount: n + 1 });
        });
        lastError = null;
        return { ok: true };
      } catch (e) {
        lastError = fromError(e);
        return lastError;
      }
    });
  }

  // ----- receiving -----
  function maybeStart() {
    if (state || !match || match.status === "lobby" || match.status === "cancelled" || !match.config) return;
    const startedAt = toMillis(match.startedAt);
    if (startedAt === null) return;
    state = createMatchState({ ...match.config, startedAt });
    pump();
  }

  function pump() {
    if (!state) return;
    let changed = false;
    while (inbox.has(state.nextSeq)) {
      const e = inbox.get(state.nextSeq);
      inbox.delete(e.seq);
      offset = e.at - now();
      haveOffset = true;
      state = applyEvent(state, e);
      changed = true;
    }
    if (changed) {
      autoActions();
      emit();
    }
  }

  // The protocol steps this client does by itself.
  function autoActions() {
    const me = myOwner();
    if (!me || !state || closedFlag) return;
    const g = state.game;

    // Reveal, once everyone has committed.
    if (!g.over && !g.resolution && state.plan.commits[me] && !state.plan.reveals[me]) {
      const req = requiredOwners(state);
      const key = `reveal:${g.turn}:${me}`;
      if (req.every((o) => state.plan.commits[o]) && !sent.has(key)) {
        sent.add(key);
        revealNow(g.turn, me);
      }
    }
    // Take control back after an AI takeover.
    const count = state.takeoverCount[me] || 0;
    if (autoRelease && state.takenOver.includes(me) && !state.resignQueue.includes(me) && !g.over) {
      const key = `release:${me}:${count}`;
      if (!sent.has(key)) {
        sent.add(key);
        append("release", {}, me);
      }
    }
    // Publish the fingerprint of every finished turn.
    for (const t of Object.keys(state.fingerprints)) {
      const key = `check:${t}`;
      if (!sent.has(key) && !(state.checks[t] && state.checks[t][me])) {
        sent.add(key);
        append("check", { turn: Number(t), hash: state.fingerprints[t] }, me);
      }
    }
    // Tell the lobby the match is over (any player may).
    if (g.over && !overMarked && match && match.status === "playing") {
      overMarked = true;
      markOver(g.winnerOwnerId);
    }
  }

  async function revealNow(turn, me) {
    let p = pending && pending.turn === turn ? pending : null;
    if (!p && pendingStore) {
      const text = await pendingStore.get(pendingKey(code, me));
      const parsed = text ? parseJson(text) : null;
      if (parsed && parsed.turn === turn) p = parsed;
    }
    if (!p) {
      lastError = fail("lost_orders", "Your committed orders were lost (the page was reloaded). The turn will time out and the AI will play for you.");
      emit();
      return;
    }
    await append("reveal", { turn, orders: JSON.stringify(p.orders), salt: p.salt }, me);
  }

  async function markOver(winner) {
    try {
      const { db: d, f } = await db(fb);
      await f.updateDoc(f.doc(d, "matches", code), { status: "over", winner: winner ?? null });
    } catch (e) {
      /* any player may mark it; if this one cannot, another will */
    }
  }

  let closedFlag = false;

  return {
    // ----- lobby -----
    async create(settings = {}) {
      const res = await createMatch({ fb, uid, name, unlocks, settings });
      if (res.ok) await this.open(res.code);
      return res;
    },
    async join(joinCode) {
      const c = String(joinCode).trim().toUpperCase();
      const res = await joinMatch({ fb, uid, code: c, name, unlocks });
      if (res.ok) await this.open(c);
      return res;
    },
    async leave() {
      if (!code) return fail("not_open", "No match is open.");
      const res = await leaveMatch({ fb, uid, code });
      if (res.ok) this.close();
      return res;
    },
    async start() {
      if (!code) return fail("not_open", "No match is open.");
      return startMatch({ fb, uid, code });
    },

    // Starts following a match (its lobby, then its events).
    async open(c) {
      const { db: d, f } = await db(fb);
      code = String(c).trim().toUpperCase();
      closedFlag = false;
      unsubs.push(
        f.onSnapshot(
          f.doc(d, "matches", code),
          (snap) => {
            match = snap.exists() ? snap.data() : null;
            maybeStart();
            emit();
          },
          (e) => {
            lastError = fromError(e);
            emit();
          }
        )
      );
      unsubs.push(
        f.onSnapshot(
          f.query(f.collection(d, "matches", code, "events"), f.orderBy("seq")),
          (snap) => {
            for (const doc of snap.docs) {
              const e = doc.data();
              const at = toMillis(e.at);
              if (at === null) continue; // not stamped by the server yet
              if (state && e.seq < state.nextSeq) continue;
              if (!inbox.has(e.seq)) inbox.set(e.seq, { seq: e.seq, kind: e.kind, owner: e.owner, by: e.by, at, data: e.data });
            }
            pump();
          },
          (e) => {
            lastError = fromError(e);
            emit();
          }
        )
      );
      return { ok: true, code };
    },

    close() {
      closedFlag = true;
      for (const u of unsubs) u();
      unsubs = [];
      code = null;
    },

    // ----- playing -----
    // Commits to the orders for this turn (they are revealed automatically
    // once everyone has committed).
    async submitOrders(orders) {
      if (!state) return fail("not_started", "The match has not started.");
      const me = myOwner();
      if (!me) return fail("not_a_player", "You are watching this match.");
      const g = state.game;
      if (g.over) return fail("game_over", "The match is over.");
      if (g.resolution) return fail("not_planning", "The turn is already being played.");
      if (!requiredOwners(state).includes(me)) return fail("not_required", "The AI is playing for you right now.");
      if (state.plan.commits[me]) return fail("already_submitted", "You have already sent your orders this turn.");
      const salt = randomHex(12);
      const hash = sha256(canonicalJson(orders) + salt);
      pending = { turn: g.turn, orders, salt };
      if (pendingStore) await pendingStore.set(pendingKey(code, me), JSON.stringify(pending));
      return append("commit", { turn: g.turn, hash }, me);
    },

    // One action in one battle. Checked here first, so an impossible action is
    // never written to the list.
    async battleAction(battleId, action) {
      if (!state) return fail("not_started", "The match has not started.");
      const me = myOwner();
      if (!me) return fail("not_a_player", "You are watching this match.");
      const check = submitBattleAction(state.game, battleId, action, me);
      if (!check.ok) return fail(check.code, check.reason);
      return append("battle", { battleId, action: JSON.stringify(action) }, me);
    },

    async resign() {
      if (!myOwner()) return fail("not_a_player", "You are watching this match.");
      return append("resign", {}, myOwner());
    },

    async release() {
      return append("release", {}, myOwner());
    },

    // Asks for the AI to take over a player who ran out of time. The match
    // list decides whether it counts.
    async requestTakeover(subject) {
      return append("takeover", { subject }, myOwner());
    },

    // Call this every second or so: it asks for a takeover when a player has run
    // out of time, using the server's clock as seen in the event list.
    // nowOverride (ms, server time) is for tests.
    tick(nowOverride) {
      if (!state || closedFlag || state.game.over) return;
      const me = myOwner();
      if (!me) return;
      const t = nowOverride ?? serverNow();
      const g = state.game;
      const ask = (subject, key) => {
        if (sent.has(key)) return;
        sent.add(key);
        append("takeover", { subject }, me);
      };
      if (!g.resolution) {
        if (TURN_TIMER_MS > 0 && t >= planningDeadline(state)) {
          for (const o of requiredOwners(state)) {
            if (o !== me && !state.plan.reveals[o]) ask(o, `takeover:${g.turn}:${o}:${state.takeoverCount[o] || 0}`);
          }
        }
      } else if (BATTLE_TIMER_MS > 0) {
        for (const b of pendingBattles(state)) {
          const a = getActiveUnit(b.state);
          if (a && a.ownerId !== me && !isAiControlled(state, a.ownerId) && t >= battleDeadline(state, b.id)) {
            ask(a.ownerId, `takeover:${b.id}:${a.ownerId}:${state.takeoverCount[a.ownerId] || 0}:${state.battleAt[b.id]}`);
          }
        }
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getView,
    getState: () => state,
    // For tests: write any event.
    debugAppend: (kind, data, owner) => append(kind, data, owner),
  };
}

// ---------------------------------------------------------------
// 5. Security rules
// ---------------------------------------------------------------
// Paste FIRESTORE_RULES_WITH_MATCHES (below) into Firebase console -> Firestore
// -> Rules, in place of the rules from firebase.js. It keeps the rules for a
// player's own saves and adds the matches. TRY THEM in the Rules Playground (or
// the emulator) before relying on them: they could not be tested here.
//
//  - Anyone signed in can READ a match (to join with the code or to watch).
//  - A lobby is created with the creator as the only player.
//  - Joining, leaving, starting or cancelling is allowed only while in the lobby
//    (only the host can start), and only touches the player list, the status,
//    the configuration and the start time.
//  - While playing, a player can only add ONE event: the event's number must be
//    the match's current event count, the count must go up by exactly one in the
//    same write, and the author must be a player of the match. Events can never
//    be changed or deleted. A player can also mark the match over.
export const MATCH_RULES = `    // Online matches (matchSync.js).
    match /matches/{matchId} {
      allow read: if request.auth != null;

      allow create: if request.auth != null
        && request.resource.data.hostUid == request.auth.uid
        && request.resource.data.status == 'lobby'
        && request.resource.data.eventCount == 0
        && request.resource.data.uids.size() == 1;

      // In the lobby: join, leave, start, cancel.
      allow update: if request.auth != null
        && resource.data.status == 'lobby'
        && request.resource.data.hostUid == resource.data.hostUid
        && request.resource.data.eventCount == 0
        && request.resource.data.diff(resource.data).affectedKeys()
             .hasOnly(['players', 'uids', 'status', 'config', 'startedAt'])
        && (request.resource.data.status == 'lobby'
            || request.resource.data.status == 'cancelled'
            || (request.resource.data.status == 'playing' && request.auth.uid == resource.data.hostUid));

      // While playing: add one event, or mark the match over.
      allow update: if request.auth != null
        && resource.data.status == 'playing'
        && request.auth.uid in resource.data.uids.values()
        && (
          (request.resource.data.eventCount == resource.data.eventCount + 1
            && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['eventCount']))
          || (request.resource.data.status == 'over'
            && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status', 'winner']))
        );

      match /events/{eventId} {
        allow read: if request.auth != null;
        allow create: if request.auth != null
          && request.resource.data.by == request.auth.uid
          && request.auth.uid in get(/databases/$(database)/documents/matches/$(matchId)).data.uids.values()
          && eventId == string(get(/databases/$(database)/documents/matches/$(matchId)).data.eventCount)
          && getAfter(/databases/$(database)/documents/matches/$(matchId)).data.eventCount
               == get(/databases/$(database)/documents/matches/$(matchId)).data.eventCount + 1
          && request.resource.data.seq == int(eventId)
          && request.resource.data.keys().hasOnly(['seq', 'kind', 'owner', 'by', 'at', 'data'])
          && request.resource.data.data is string
          && request.resource.data.data.size() < 20000;
        allow update, delete: if false;
      }
    }
`;

export const FIRESTORE_RULES_WITH_MATCHES = FIRESTORE_RULES.replace("    // Everything else is closed.", `${MATCH_RULES}\n    // Everything else is closed.`);

// ---------------------------------------------------------------
// Self test (async: await matchSyncSelfTest() in the browser console).
// It runs whole matches between simulated players against an in-memory
// stand-in for Firestore.
// ---------------------------------------------------------------

import { createFirebase, makeFakeCloud, makeFakeSdk, ensureUser } from "./firebase.js";
import { planActivation } from "./battleAI.js";
import { placeArmy } from "./overworld.js";

export async function matchSyncSelfTest() {
  const eq = (actual, expected, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`matchSyncSelfTest "${label}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // --- Helpers ---
  eq(sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "sha256 of nothing");
  eq(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "sha256 of abc");
  eq(sha256("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1", "sha256 of a two-block text");
  eq(sha256("é€𝄞").length, 64, "sha256 handles non-ASCII text");
  eq(canonicalJson({ b: 1, a: [2, { d: undefined, c: 3 }], z: null }), '{"a":[2,{"c":3}],"b":1,"z":null}', "canonical JSON: sorted keys, no undefined");
  eq(canonicalJson({ x: 1, y: 2 }), canonicalJson({ y: 2, x: 1 }), "same data, same text");
  eq(toMillis({ seconds: 2, nanoseconds: 500000000 }), 2500, "timestamps");

  // --- The reducer, event by event ---
  const players2 = [
    { ownerId: "p1", isAI: false, uid: "u1", name: "Ana", unlocks: [] },
    { ownerId: "p2", isAI: false, uid: "u2", name: "Bo", unlocks: [] },
  ];
  const config = { version: 1, seed: "ms1", layout: "ring", startedAt: 1000, players: players2 };
  let seq = 0;
  const ev = (kind, owner, by, at, data) => ({ seq: seq++, kind, owner, by, at, data: JSON.stringify(data) });
  const commitOf = (orders, salt) => sha256(canonicalJson(orders) + salt);
  // The next event for a state (so that branching from one state in several tests stays in order).
  const go = (state, kind, owner, by, at, data) => applyEvent(state, { seq: state.nextSeq, kind, owner, by, at, data: JSON.stringify(data) });
  const lastReason = (s) => s.rejected[s.rejected.length - 1] && s.rejected[s.rejected.length - 1].reason;
  const submit = (state, owner, uid, orders, at, salt = "salt") => {
    let s = go(state, "commit", owner, uid, at, { turn: state.game.turn, hash: commitOf(orders, salt) });
    return s;
  };
  const reveal = (state, owner, uid, orders, at, salt = "salt") => go(state, "reveal", owner, uid, at, { turn: state.game.turn, orders: JSON.stringify(orders), salt });

  let s0 = createMatchState(config);
  eq([s0.game.turn, s0.nextSeq, s0.plan.startedAt, requiredOwners(s0)], [1, 0, 1000, ["p1", "p2"]], "a match starts at turn 1, waiting for both players");
  eq(JSON.stringify(createMatchState(config)), JSON.stringify(s0), "the same configuration always makes the same game");

  seq = 0;
  let s = submit(s0, "p1", "u1", [], 2000);
  eq(Object.keys(s.plan.commits), ["p1"], "a commit is recorded");
  s = go(s, "commit", "p1", "u1", 2100, { turn: 1, hash: commitOf([], "x") });
  eq(lastReason(s), "already_committed", "a second commit is ignored");
  s = go(s, "commit", "p2", "u1", 2200, { turn: 1, hash: commitOf([], "x") });
  eq(lastReason(s), "not_author", "you cannot commit for someone else");
  s = go(s, "commit", "p2", "u2", 2300, { turn: 7, hash: commitOf([], "x") });
  eq(lastReason(s), "wrong_phase", "a commit for another turn is ignored");
  s = go(s, "commit", "p2", "u2", 2400, { turn: 1, hash: "nothex" });
  eq(lastReason(s), "bad_hash", "a malformed commit is ignored");
  s = go(s, "reveal", "p2", "u2", 2450, { turn: 1, orders: "[]", salt: "x" });
  eq(lastReason(s), "no_commit", "no reveal without a commit");
  s = reveal(s, "p1", "u1", [{ type: "repay" }], 2500);
  eq(lastReason(s), "hash_mismatch", "a reveal that does not match its commit is refused");
  s = reveal(s, "p1", "u1", [], 2600, "other-salt");
  eq(lastReason(s), "hash_mismatch", "so is one with the wrong salt");
  s = reveal(s, "p1", "u1", [], 2700);
  eq([Object.keys(s.plan.reveals), s.game.turn], [["p1"], 1], "a correct reveal is recorded, the turn waits for the other player");
  s = submit(s, "p2", "u2", [], 2800, "salt2");
  s = reveal(s, "p2", "u2", [], 2900, "salt2");
  eq([s.game.turn, s.game.resolution, s.plan.turn, s.plan.startedAt, Object.keys(s.plan.commits)], [2, null, 2, 2900, []], "when both have revealed the turn is played and the next planning starts");
  eq(typeof s.fingerprints[1], "string", "the finished turn has a fingerprint");
  // Checks
  s = go(s, "check", "p1", "u1", 3000, { turn: 1, hash: s.fingerprints[1] });
  eq([s.checks[1], s.desync], [{ p1: true }, null], "a matching fingerprint is fine");
  const bad = go(s, "check", "p2", "u2", 3100, { turn: 1, hash: "0".repeat(64) });
  eq(bad.desync && bad.desync.owner, "p2", "a different fingerprint is flagged as a desync");
  eq(lastReason(go(s, "bogus", "p1", "u1", 3200, {})), "unknown_kind", "unknown events are ignored");

  // The same events always give the same game
  const log = [];
  seq = 0;
  let a1 = s0;
  const push = (kind, owner, by, at, data) => {
    const e = ev(kind, owner, by, at, data);
    log.push(e);
    a1 = applyEvent(a1, e);
  };
  push("commit", "p1", "u1", 2000, { turn: 1, hash: commitOf([], "a") });
  push("commit", "p2", "u2", 2100, { turn: 1, hash: commitOf([], "b") });
  push("reveal", "p2", "u2", 2200, { turn: 1, orders: "[]", salt: "b" });
  push("reveal", "p1", "u1", 2300, { turn: 1, orders: "[]", salt: "a" });
  let a2 = createMatchState(config);
  for (const e of log) a2 = applyEvent(a2, e);
  eq(JSON.stringify(a2), JSON.stringify(a1), "replaying the same events gives an identical state");
  eq(a2.game.turn, 2, "and the turn was played");

  // --- A battle between the two players ---
  const fight = () => {
    let st = createMatchState(config);
    const A = st.game.armies.find((x) => x.ownerId === "p1").id;
    const B = st.game.armies.find((x) => x.ownerId === "p2").id;
    st = { ...st, game: { ...st.game, world: placeArmy(placeArmy(st.game.world, A, 200, 200), B, 260, 200) } };
    seq = 0;
    const orders1 = [{ type: "move", armyId: A, target: { x: 400, y: 200 } }];
    st = submit(st, "p1", "u1", orders1, 2000, "s1");
    st = submit(st, "p2", "u2", [], 2100, "s2");
    st = reveal(st, "p1", "u1", orders1, 2200, "s1");
    st = reveal(st, "p2", "u2", [], 2300, "s2");
    return st;
  };
  let bs = fight();
  eq([bs.game.resolution !== null, pendingBattles(bs).length], [true, 1], "contact starts a battle that waits for the players");
  const bid = pendingBattles(bs)[0].id;
  const uidFor = (owner) => (owner === "p1" ? "u1" : "u2");
  const wrongOwner = (o) => (o === "p1" ? "p2" : "p1");
  let t = 3000;
  const active0 = getActiveUnit(pendingBattles(bs)[0].state).ownerId;
  const wrong = go(bs, "battle", wrongOwner(active0), uidFor(wrongOwner(active0)), t, { battleId: bid, action: JSON.stringify({ type: "end" }) });
  eq(lastReason(wrong).startsWith("illegal_action"), true, "acting when it is not your unit's turn is ignored");
  const spoof = go(bs, "battle", active0, uidFor(wrongOwner(active0)), t, { battleId: bid, action: JSON.stringify({ type: "end" }) });
  eq(lastReason(spoof), "not_author", "acting as someone else is ignored");
  for (let i = 0; i < 400 && bs.game.resolution; i++) {
    const b = pendingBattles(bs)[0];
    const owner = getActiveUnit(b.state).ownerId;
    t += 1000;
    bs = go(bs, "battle", owner, uidFor(owner), t, { battleId: b.id, action: JSON.stringify(planActivation(b.state)[0]) });
  }
  eq([bs.game.resolution, bs.game.turn, bs.rejected.length], [null, 2, 0], "playing the battle out finishes the turn");
  eq(bs.game.battles, {}, "and the next planning starts clean");

  // --- Takeovers ---
  seq = 0;
  let tk = submit(createMatchState(config), "p1", "u1", [], 2000, "a");
  tk = reveal(tk, "p1", "u1", [], 2100, "a");
  const deadline = planningDeadline(tk);
  eq(deadline, 1000 + TURN_TIMER_MS, "the planning deadline comes from the log");
  let early = go(tk, "takeover", "p1", "u1", deadline - 1, { subject: "p2" });
  eq(lastReason(early), "too_early", "a takeover before the timer runs out is ignored");
  eq(lastReason(go(tk, "takeover", "p1", "u1", deadline, { subject: "p1" })), "too_early", "and nobody can take over a player who already revealed");
  eq(lastReason(go(tk, "takeover", "p1", "uX", deadline, { subject: "p2" })), "not_a_player", "only the match's players can ask");
  const taken = go(tk, "takeover", "p1", "u1", deadline, { subject: "p2" });
  eq([taken.takenOver, taken.game.turn], [["p2"], 2], "after the timer the AI plays for the missing player and the turn goes on");
  const back = go(taken, "release", "p2", "u2", deadline + 5000, {});
  eq(back.takenOver, [], "the player can take control back");
  eq(lastReason(go(back, "release", "p2", "u2", deadline + 6000, {})), "not_taken_over", "only after being taken over");
  eq(lastReason(go(tk, "release", "p1", "u1", deadline, {})), "not_taken_over", "release needs a takeover");
  // Coming back too late for the turn: the AI finishes it, the player returns for the next one
  seq = 0;
  let late = submit(createMatchState(config), "p1", "u1", [], 2000, "a");
  const lateDeadline = planningDeadline(late);
  late = go(late, "takeover", "p1", "u1", lateDeadline, { subject: "p2" });
  eq([late.takenOver, late.game.turn], [["p2"], 1], "taken over while the other player has only committed");
  late = go(late, "release", "p2", "u2", lateDeadline + 500, {});
  eq([late.takenOver, late.releaseQueue], [["p2"], ["p2"]], "a release after the deadline waits for the next turn");
  eq(lastReason(go(late, "release", "p2", "u2", lateDeadline + 600, {})), "already_released", "and cannot be repeated");
  eq(lastReason(go(late, "takeover", "p1", "u1", lateDeadline + 700, { subject: "p2" })), "already_ai", "nobody can take over again in the meantime (no ping-pong)");
  late = reveal(late, "p1", "u1", [], lateDeadline + 800, "a");
  eq([late.game.turn, late.takenOver, late.releaseQueue], [2, [], []], "the AI finished the turn, then the player was released");
  eq(late.plan.startedAt, lateDeadline + 800, "and the next turn gives everyone a full timer");
  // In a battle
  seq = 0;
  let tb = fight();
  const tbBattle = pendingBattles(tb)[0];
  const tbOwner = getActiveUnit(tbBattle.state).ownerId;
  const other = wrongOwner(tbOwner);
  const bd = battleDeadline(tb, tbBattle.id);
  eq(lastReason(go(tb, "takeover", other, uidFor(other), bd - 1, { subject: tbOwner })), "too_early", "a battle takeover waits for the battle timer");
  const tb2 = go(tb, "takeover", other, uidFor(other), bd, { subject: tbOwner });
  eq(tb2.takenOver, [tbOwner], "after it, the AI plays that player's units");
  eq(tb2.game.battles[tbBattle.id].actions.length > 0, true, "and the battle moves on by itself");
  const tb3 = go(tb2, "release", tbOwner, uidFor(tbOwner), bd + 100, {});
  eq(tb3.takenOver, [], "in a battle the player takes control back at once");
  const nextActive = pendingBattles(tb3).length > 0 ? getActiveUnit(pendingBattles(tb3)[0].state) : null;
  if (nextActive && nextActive.ownerId === tbOwner) {
    eq(battleDeadline(tb3, tbBattle.id) > bd + 100, true, "and the battle timer starts again, so they are not taken over right away");
  }
  // AI players and eliminated players cannot be taken over
  const withAi = createMatchState({ ...config, players: [players2[0], { ownerId: "ai1", isAI: true, uid: null, name: "AI 1", unlocks: [] }] });
  eq(lastReason(applyEvent(withAi, { seq: 0, kind: "takeover", owner: "p1", by: "u1", at: 999999, data: JSON.stringify({ subject: "ai1" }) })), "bad_subject", "AI players are not taken over");
  eq(requiredOwners(withAi), ["p1"], "AI players are never waited for");

  // --- Resigning ---
  seq = 0;
  const rs = go(createMatchState(config), "resign", "p2", "u2", 2000, {});
  eq([rs.game.over, rs.game.winnerOwnerId, rs.resigned], [true, "p1", ["p2"]], "resigning gives the win to the other player");
  eq(lastReason(go(rs, "commit", "p1", "u1", 2100, { turn: 1, hash: commitOf([], "x") })), "game_over", "nothing happens after the end");
  seq = 0;
  let rq = fight();
  rq = go(rq, "resign", "p2", "u2", 3000, {});
  eq([rq.resignQueue, rq.takenOver, rq.resigned], [["p2"], ["p2"], []], "resigning in a battle waits for the turn to end, and the AI finishes the battle");
  for (let i = 0; i < 400 && rq.game.resolution; i++) {
    const b = pendingBattles(rq)[0];
    const owner = getActiveUnit(b.state).ownerId;
    rq = go(rq, "battle", owner, uidFor(owner), 4000 + i, { battleId: b.id, action: JSON.stringify(planActivation(b.state)[0]) });
  }
  eq([rq.game.resolution, rq.resigned, rq.game.over], [null, ["p2"], true], "then the resignation is applied");

  // --- The lobby (against the simulated Firestore) ---
  const cloud = makeFakeCloud();
  const real = { apiKey: "AIzaFake", authDomain: "d.firebaseapp.com", projectId: "demo", appId: "1:2:web:3" };
  const pendingMem = new Map();
  const memStore = { get: async (k) => pendingMem.get(k) ?? null, set: async (k, v) => void pendingMem.set(k, v), remove: async (k) => void pendingMem.delete(k) };
  const mk = async (uid, nm, extra = {}) => {
    const fake = makeFakeSdk({ uid }, cloud);
    const fb = createFirebase({ config: real, importer: fake.importer });
    await ensureUser(fb);
    return { fb, uid, client: createMatchClient({ fb, uid, name: nm, now: () => cloud.now(), pendingStore: memStore, ...extra }) };
  };
  const A = await mk("uA", "Ana");
  const B = await mk("uB", "Bo");
  const C = await mk("uC", "Cy");
  const created = await A.client.create({ seed: "lobby-seed", maxPlayers: 2 });
  eq([created.ok, created.code.length, created.ownerId], [true, 6, "p1"], "a lobby is created with a short code");
  const code = created.code;
  eq(A.client.getView().phase, "lobby", "the host sees the lobby");
  const joined = await B.client.join(code.toLowerCase());
  eq([joined.ok, joined.ownerId], [true, "p2"], "a second player joins (codes are not case sensitive)");
  eq((await C.client.join(code)).code, "full", "a third player is told the match is full");
  eq((await B.client.join(code)).rejoined, true, "joining again returns the same place");
  eq((await createFirebaseJoin(cloud, real, "uD", "ZZZZZZ")).code, "not_found", "an unknown code is explained");
  await sleep(10);
  eq(A.client.getView().lobby.players.map((p) => p.name), ["Ana", "Bo"], "both players see each other");
  eq((await B.client.start()).code, "not_host", "only the host can start");
  eq((await A.client.start()).ok, true, "the host starts the match");
  eq((await createFirebaseJoin(cloud, real, "uE", code)).code, "started", "nobody joins after the start");
  await sleep(20);
  eq([A.client.getView().phase, B.client.getView().phase, A.client.getView().myOwnerId, B.client.getView().myOwnerId], ["playing", "playing", "p1", "p2"], "both players are in the game");

  // --- A real match between two simulated players ---
  const stepBot = async (P) => {
    const v = P.client.getView();
    if (v.phase !== "playing" || !v.myOwnerId) return;
    const me = v.myOwnerId;
    if (v.myState === "planning") {
      await P.client.submitOrders(planOrders(v.game, [me])[me] || []);
    } else if (v.myState === "battles") {
      for (const b of Object.values(v.game.battles)) {
        if (b.done) continue;
        const active = getActiveUnit(b.state);
        if (active && active.ownerId === me) {
          const key = `${b.id}:${b.actions.length}`;
          if (P.bot.has(key)) continue;
          P.bot.add(key);
          await P.client.battleAction(b.id, planActivation(b.state)[0]);
        }
      }
    }
  };
  A.bot = new Set();
  B.bot = new Set();
  let stopped = false;
  const runBots = async (players, until, maxMs = 20000) => {
    const started = Date.now();
    while (!stopped && Date.now() - started < maxMs) {
      for (const P of players) await stepBot(P);
      await sleep(2);
      if (until()) return true;
    }
    return false;
  };
  cloud.latency = 2; // transactions overlap, like real traffic
  const reached = await runBots([A, B], () => A.client.getView().game.turn >= 5 || A.client.getView().phase === "over");
  eq(reached, true, "the bots played several turns");
  await sleep(30);
  const vA = A.client.getView();
  const vB = B.client.getView();
  eq(JSON.stringify(vA.game), JSON.stringify(vB.game), "both players hold exactly the same game");
  eq([vA.desync, vB.desync, vA.ignoredEvents, vB.ignoredEvents], [null, null, 0, 0], "no desync, and no event was ignored");
  eq(cloud.stats.retries > 0, true, "players really wrote at the same time and the transactions retried");
  const eventDocs = [...cloud.store.keys()].filter((k) => k.startsWith(`matches/${code}/events/`));
  eq(eventDocs.length, A.client.getView().eventCount, "every event is in the list");
  eq(eventDocs.map((k) => Number(k.split("/").pop())).sort((x, y) => x - y).every((n, i) => n === i), true, "the numbers are 0, 1, 2... with no gaps or doubles");
  eq(Object.keys(A.client.getState().checks).length > 0, true, "the players checked each other's fingerprints");

  // A late joiner (and a spectator) rebuild the same game from the list
  const D = await mk("uD", "Dee");
  await D.client.open(code);
  await sleep(40);
  eq(JSON.stringify(D.client.getView().game), JSON.stringify(vA.game), "someone who arrives later replays the list into the same game");
  eq([D.client.getView().myOwnerId, D.client.getView().myState], [null, "spectating"], "and is only watching");
  eq((await D.client.submitOrders([])).code, "not_a_player", "spectators cannot act");
  D.client.close();

  // --- Orders stay hidden until everyone has committed ---
  const cloud2 = makeFakeCloud();
  const mk2 = async (uid, nm, extra = {}) => {
    const fake = makeFakeSdk({ uid }, cloud2);
    const fb = createFirebase({ config: real, importer: fake.importer });
    await ensureUser(fb);
    return { fb, uid, client: createMatchClient({ fb, uid, name: nm, now: () => cloud2.now(), pendingStore: memStore, ...extra }) };
  };
  const P1 = await mk2("u1x", "Ana");
  const P2 = await mk2("u2x", "Bo");
  const c2 = (await P1.client.create({ seed: "hidden", maxPlayers: 2 })).code;
  await P2.client.join(c2);
  await P1.client.start();
  await sleep(20);
  const kinds = () => [...cloud2.store.entries()].filter(([k]) => k.startsWith(`matches/${c2}/events/`)).map(([, v]) => `${v.kind}:${v.owner}`);
  await P1.client.submitOrders([]);
  await sleep(30);
  eq(kinds(), ["commit:p1"], "after one player commits nothing is revealed");
  eq(P1.client.getView().myState, "committed", "the player is told to wait");
  eq((await P1.client.submitOrders([])).code, "already_submitted", "orders can only be sent once");
  await P2.client.submitOrders([]);
  await sleep(60);
  eq(kinds().filter((k) => k.startsWith("reveal")).sort(), ["reveal:p1", "reveal:p2"], "once everyone has committed, both reveal");
  eq(P1.client.getView().game.turn, 2, "and the turn is played");

  // --- A reload between commit and reveal ---
  await P1.client.submitOrders([]);
  await sleep(20);
  P1.client.close();
  const P1b = { ...P1, client: createMatchClient({ fb: P1.fb, uid: P1.uid, name: "Ana", now: () => cloud2.now(), pendingStore: memStore }) };
  await P1b.client.open(c2);
  await sleep(30);
  await P2.client.submitOrders([]);
  await sleep(80);
  eq(P1b.client.getView().game.turn, 3, "a player who reloads after committing still reveals (the orders were kept)");
  const lost = { ...P1, client: createMatchClient({ fb: P1.fb, uid: P1.uid, name: "Ana", now: () => cloud2.now(), pendingStore: null }) };
  P1b.client.close();
  await lost.client.open(c2);
  await sleep(30);

  // --- A player who stops answering ---
  // Both are at turn 3, planning. Bo plays, Ana does not.
  await P2.client.submitOrders([]);
  await sleep(30);
  lost.client.close();
  const waiting = P2.client.getView();
  eq(waiting.waitingFor, ["p1"], "the screen says who the turn is waiting for");
  cloud2.advance(TURN_TIMER_MS + 1000);
  P2.client.tick();
  await sleep(40);
  eq(P2.client.getView().takenOver.includes("p1"), true, "after the timer the AI takes over for the missing player");
  eq(P2.client.getView().game.turn >= 4, true, "and the turn goes on without them");

  // The missing player comes back and takes control again
  const P1c = { ...P1, client: createMatchClient({ fb: P1.fb, uid: P1.uid, name: "Ana", now: () => cloud2.now(), pendingStore: memStore }) };
  await P1c.client.open(c2);
  await sleep(60);
  eq(P1c.client.getView().takenOver.includes("p1"), false, "when they return they take control back by themselves");
  eq(JSON.stringify(P1c.client.getView().game), JSON.stringify(P2.client.getView().game), "and see the same game");

  // --- Resigning in the session ---
  await P1c.client.resign();
  await sleep(60);
  eq([P2.client.getView().phase, P2.client.getView().game.winnerOwnerId], ["over", "p2"], "a resignation ends the match for everyone");
  await sleep(30);
  eq([...cloud2.store.get(`matches/${c2}`) ? [cloud2.store.get(`matches/${c2}`).status] : []], ["over"], "and the match is marked over");

  // --- Fingerprint mismatch ---
  const cloud3 = makeFakeCloud();
  const fake3 = makeFakeSdk({ uid: "u3a" }, cloud3);
  const fb3 = createFirebase({ config: real, importer: fake3.importer });
  await ensureUser(fb3);
  const Q1 = createMatchClient({ fb: fb3, uid: "u3a", name: "A", now: () => cloud3.now() });
  const fake3b = makeFakeSdk({ uid: "u3b" }, cloud3);
  const fb3b = createFirebase({ config: real, importer: fake3b.importer });
  await ensureUser(fb3b);
  const Q2 = createMatchClient({ fb: fb3b, uid: "u3b", name: "B", now: () => cloud3.now() });
  const c3 = (await Q1.create({ seed: "desync", maxPlayers: 2 })).code;
  await Q2.join(c3);
  await Q1.start();
  await sleep(20);
  await Q1.submitOrders([]);
  await Q2.submitOrders([]);
  await sleep(80);
  await Q2.debugAppend("check", { turn: 1, hash: "f".repeat(64) }, "p2");
  await sleep(30);
  eq(Q1.getView().desync && Q1.getView().desync.turn, 1, "a client that reports a different game is spotted by the others");

  // --- AI players fill the empty places ---
  const E1 = await mk2("uE1", "Solo");
  const c4 = (await E1.client.create({ seed: "aifill", maxPlayers: 3, aiFill: true })).code;
  eq((await E1.client.start()).ok, true, "one human can start a match against AI players");
  await sleep(30);
  const ev4 = E1.client.getView();
  eq(ev4.players.map((p) => [p.ownerId, p.isAI]), [["p1", false], ["ai1", true], ["ai2", true]], "AI players fill the other places");
  await E1.client.submitOrders([]);
  await sleep(60);
  eq(E1.client.getView().game.turn, 2, "and the turn is played without waiting for them");
  const lonely = await E1.client.leave();
  eq(lonely.code, "started", "you cannot leave a lobby once the match started");

  // --- Leaving a lobby ---
  const L1 = await mk2("uL1", "Host");
  const L2 = await mk2("uL2", "Guest");
  const c5 = (await L1.client.create({ maxPlayers: 2 })).code;
  await L2.client.join(c5);
  await sleep(10);
  eq((await L2.client.leave()).ok, true, "a guest can leave a lobby");
  await sleep(10);
  eq(L1.client.getView().lobby.players.length, 1, "and the host sees them go");
  eq((await L1.client.start()).code, "need_players", "a match needs at least two players");
  eq((await L1.client.leave()).cancelled, true, "when the host leaves, the lobby is cancelled");

  // --- The rules ---
  eq(MATCH_RULES.includes("matches/{matchId}") && MATCH_RULES.includes("hasOnly(['seq', 'kind', 'owner', 'by', 'at', 'data'])") && MATCH_RULES.includes("allow update, delete: if false"), true, "the event rules make events immutable and well-formed");
  eq(FIRESTORE_RULES_WITH_MATCHES.includes("users/{uid}/kv/{docId}") && FIRESTORE_RULES_WITH_MATCHES.includes("match /matches/{matchId}") && FIRESTORE_RULES_WITH_MATCHES.trimEnd().endsWith("}"), true, "the combined rules keep the saves rules and add the matches");
  eq(FIRESTORE_RULES_WITH_MATCHES.indexOf("match /matches/") < FIRESTORE_RULES_WITH_MATCHES.indexOf("match /{document=**}"), true, "the matches come before the catch-all that closes everything else");

  stopped = true;
  return true;
}

// Tries to join with a brand-new simulated player (for the tests).
async function createFirebaseJoin(cloud, real, uid, code) {
  const fake = makeFakeSdk({ uid }, cloud);
  const fb = createFirebase({ config: real, importer: fake.importer });
  await ensureUser(fb);
  return joinMatch({ fb, uid, code, name: uid });
}

export default {
  MATCH_VERSION,
  sha256,
  canonicalJson,
  toMillis,
  requiredOwners,
  planningDeadline,
  battleDeadline,
  createMatchState,
  applyEvent,
  createMatch,
  joinMatch,
  leaveMatch,
  startMatch,
  buildConfig,
  createMatchClient,
  MATCH_RULES,
  FIRESTORE_RULES_WITH_MATCHES,
  matchSyncSelfTest,
};
