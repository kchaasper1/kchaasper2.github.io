// firebase.js
// Everything the game needs from Firebase EXCEPT the sign-in screens (those
// are auth.js) and the multiplayer matches (matchSync.js). No graphics.
//
// ---------------------------------------------------------------
// WHAT IT GIVES YOU
// ---------------------------------------------------------------
//  1. LAZY LOADING. The Firebase SDK is downloaded from Google's CDN only
//     when it is first needed (init()), so offline play and the first
//     screen never wait for it, and a failed download never breaks the game:
//     init() fails with a clear error and can simply be tried again later.
//  2. CONFIG CHECK. While firebaseConfig.js still holds the "YOUR_..."
//     placeholders, status is "unconfigured" and the game runs without any
//     cloud feature.
//  3. A FIRESTORE BACKEND for saveData.js (createFirestoreBackend), so the
//     same save manager that writes to the browser can write to the cloud.
//  4. A LOCAL-FIRST MIRROR (createMirroredBackend): every write goes to the
//     browser first and to the cloud in the background, so the game works
//     offline and the cloud catches up when it can.
//  5. PROFILE SYNC (syncProfiles): joins the browser's profile with the
//     cloud profile without losing anything.
//  6. FRIENDLY ERRORS (explainFirebaseError): turns Firebase's error codes
//     into a message plus what to do about it.
//  7. SECURITY RULES (FIRESTORE_RULES) to paste into the Firebase console.
//  8. A SELF-CHECK (runFirebaseCheck) you can run from the browser console to
//     verify that your project is set up correctly, step by step.
//
// ---------------------------------------------------------------
// SETUP, ONCE, IN THE FIREBASE CONSOLE (new project)
// ---------------------------------------------------------------
//  1. Build -> Authentication -> Get started -> Sign-in method: enable
//     "Anonymous" and "Google" (Google asks for a support email).
//  2. Authentication -> Settings -> Authorized domains: make sure
//     yourname.github.io is listed ("localhost" is there by default).
//  3. Build -> Firestore Database -> Create database. Pick a location near
//     your players and start in PRODUCTION mode (locked), not test mode.
//  4. Firestore -> Rules: replace the rules with FIRESTORE_RULES below and
//     Publish. (They let each player read and write only their own data.)
//  5. Fill in firebaseConfig.js (see the instructions in that file).
//  6. Open the game, then in the browser console run:
//        const fb = (await import("./firebase.js")).getFirebase();
//        console.log((await import("./firebase.js")).describeCheck(
//          await (await import("./firebase.js")).runFirebaseCheck(fb)));
//     Every line should start with a check mark; a failing line says what to
//     fix.
//
// DATA LAYOUT (Firestore)
//   users/{uid}/kv/{key}  ->  { key, text, updatedAt }
//   The text is the JSON that saveData.js produces (a game save or the
//   profile). Storing it as one text field avoids Firestore's limits on
//   nested lists and keeps each save far below the 1 MB document limit.
//
// COST (free plan): a few document reads and writes per save. Autosave is
// debounced, so a normal session stays far below the daily free limits.
//
// NOTHING HERE HAS BEEN RUN AGAINST A REAL FIREBASE PROJECT. It is tested
// against a faithful in-memory stand-in for the SDK. That is why the
// self-check exists: run it once against your project.

import { firebaseConfig } from "./firebaseConfig.js";
import { createSaveManager, mergeProfiles } from "./saveData.js";

// ---------------------------------------------------------------
// The SDK (loaded on demand from Google's CDN)
// ---------------------------------------------------------------

// The version of the Firebase web SDK to load. Change it here only. Check
// the Firebase release notes before moving to a newer one.
export const SDK_VERSION = "13.1.0";

export function sdkUrl(name, version = SDK_VERSION) {
  return `https://www.gstatic.com/firebasejs/${version}/firebase-${name}.js`;
}

const REQUIRED_CONFIG = ["apiKey", "authDomain", "projectId", "appId"];

// True when firebaseConfig.js has real values (not the YOUR_... placeholders).
export function isConfigured(config) {
  if (!config || typeof config !== "object") return false;
  return REQUIRED_CONFIG.every((k) => typeof config[k] === "string" && config[k].trim() !== "" && !config[k].includes("YOUR_"));
}

function fbError(code, message, cause) {
  const e = new Error(message);
  e.name = "WorldBattleFirebaseError";
  e.code = code;
  if (cause) e.cause = cause;
  return e;
}

// ---------------------------------------------------------------
// Friendly errors
// ---------------------------------------------------------------

const EXPLAIN = {
  "auth/operation-not-allowed": ["This sign-in method is not turned on.", "Firebase console -> Authentication -> Sign-in method: enable Anonymous (and Google)."],
  "auth/admin-restricted-operation": ["Anonymous sign-in is not turned on.", "Firebase console -> Authentication -> Sign-in method: enable Anonymous."],
  "auth/unauthorized-domain": ["This web address is not allowed to sign in.", "Authentication -> Settings -> Authorized domains: add yourname.github.io (and localhost for testing)."],
  "auth/popup-blocked": ["The browser blocked the sign-in window.", "Allow pop-ups for this site and try again."],
  "auth/popup-closed-by-user": ["The sign-in window was closed before finishing.", ""],
  "auth/cancelled-popup-request": ["Another sign-in window was already open.", ""],
  "auth/network-request-failed": ["There is no connection to Firebase.", "Check your internet connection and try again."],
  "auth/invalid-api-key": ["The Firebase API key is not valid.", "Copy the values from the console into firebaseConfig.js again."],
  "auth/api-key-not-valid": ["The Firebase API key is not valid.", "Copy the values from the console into firebaseConfig.js again."],
  "auth/credential-already-in-use": ["That Google account already belongs to another player.", "Sign in with that account instead of linking it."],
  "auth/account-exists-with-different-credential": ["An account with this email already exists with another sign-in method.", "Sign in with the original method."],
  "auth/too-many-requests": ["Too many attempts. Please wait a moment.", "Try again in a few minutes."],
  "auth/web-storage-unsupported": ["This browser is blocking the storage that sign-in needs.", "Allow cookies and site data for this site, or leave private browsing mode."],
  "auth/user-disabled": ["This account has been disabled.", "Contact the game's owner."],
  "permission-denied": ["The cloud refused the request.", "Publish the security rules (FIRESTORE_RULES in firebase.js) and make sure you are signed in."],
  unauthenticated: ["You are not signed in.", "Sign in first."],
  unavailable: ["The cloud cannot be reached right now.", "Check your connection. The game keeps working offline and will sync later."],
  "failed-precondition": ["The database is not ready.", "Firebase console -> Firestore Database -> Create database."],
  "not-found": ["The Firestore database does not exist yet.", "Firebase console -> Firestore Database -> Create database."],
  "resource-exhausted": ["The cloud quota was reached.", "Try again later: free-plan limits reset every day."],
  "deadline-exceeded": ["The cloud took too long to answer.", "Try again in a moment."],
  aborted: ["The cloud was busy.", "Try again."],
};
const RETRYABLE = new Set(["unavailable", "deadline-exceeded", "aborted", "auth/network-request-failed", "auth/too-many-requests", "sdk_unavailable", "resource-exhausted"]);

// Turns any Firebase (or network) error into { code, message, hint, retryable }.
export function explainFirebaseError(e) {
  let code = e && e.code ? String(e.code).replace(/^firestore\//, "") : "";
  if (!code && e && /api key not valid/i.test(String(e.message))) code = "auth/api-key-not-valid";
  const known = EXPLAIN[code];
  if (known) return { code, message: known[0], hint: known[1], retryable: RETRYABLE.has(code) };
  if (code === "sdk_unavailable" || code === "unconfigured") {
    return { code, message: e.message, hint: code === "unconfigured" ? "Fill in firebaseConfig.js." : "Check your connection and try again.", retryable: RETRYABLE.has(code) };
  }
  return { code: code || "unknown", message: (e && e.message) || "Something went wrong with the cloud.", hint: "", retryable: false };
}

// ---------------------------------------------------------------
// The Firebase controller
// ---------------------------------------------------------------

// config    the web config (default: firebaseConfig.js)
// importer  how to load an SDK file from its address (default: import()),
//           replaceable for tests
// Status: "unconfigured" | "idle" | "loading" | "ready" | "failed"
export function createFirebase({ config = firebaseConfig, importer, version = SDK_VERSION } = {}) {
  const load = importer || ((url) => import(url));
  const configured = isConfigured(config);
  let status = configured ? "idle" : "unconfigured";
  let sdk = null;
  let initPromise = null;
  let lastError = null;

  async function init() {
    if (status === "unconfigured") throw fbError("unconfigured", "Firebase is not set up yet: firebaseConfig.js still has placeholder values.");
    if (status === "ready") return sdk;
    if (initPromise) return initPromise;
    status = "loading";
    initPromise = (async () => {
      try {
        const [appMod, authMod, fsMod] = await Promise.all([load(sdkUrl("app", version)), load(sdkUrl("auth", version)), load(sdkUrl("firestore", version))]);
        const app = appMod.getApps && appMod.getApps().length > 0 ? appMod.getApp() : appMod.initializeApp(config);
        sdk = { app, auth: authMod.getAuth(app), db: fsMod.getFirestore(app), appMod, authMod, fsMod };
        status = "ready";
        lastError = null;
        return sdk;
      } catch (e) {
        status = "failed";
        lastError = e;
        initPromise = null; // allows trying again later
        throw fbError("sdk_unavailable", "Could not load Firebase. Check your internet connection.", e);
      }
    })();
    return initPromise;
  }

  return {
    config,
    isConfigured: configured,
    init,
    get status() {
      return status;
    },
    get sdk() {
      return sdk;
    },
    get error() {
      return lastError;
    },
  };
}

let defaultController = null;

// The shared controller for the game, built from firebaseConfig.js.
export function getFirebase() {
  if (!defaultController) defaultController = createFirebase();
  return defaultController;
}

// ---------------------------------------------------------------
// Signing in (the minimum: auth.js builds the Google upgrade on this)
// ---------------------------------------------------------------

// Waits until Firebase knows whether someone is signed in (it restores the
// last session asynchronously). Resolves to the user or null.
export function authReady(fb) {
  return new Promise((resolve, reject) => {
    const { auth, authMod } = fb.sdk;
    let off = null;
    let done = false;
    off = authMod.onAuthStateChanged(
      auth,
      (user) => {
        if (done) return;
        done = true;
        if (off) off();
        resolve(user);
      },
      (err) => {
        if (done) return;
        done = true;
        if (off) off();
        reject(err);
      }
    );
    if (done && off) off();
  });
}

// The signed-in user, signing in anonymously if there is none yet. The same
// browser keeps the same anonymous player between visits.
export async function ensureUser(fb) {
  await fb.init();
  const existing = await authReady(fb);
  if (existing) return existing;
  const cred = await fb.sdk.authMod.signInAnonymously(fb.sdk.auth);
  return cred.user;
}

export function currentUid(fb) {
  return fb.sdk && fb.sdk.auth && fb.sdk.auth.currentUser ? fb.sdk.auth.currentUser.uid : null;
}

// ---------------------------------------------------------------
// Firestore backend for saveData.js
// ---------------------------------------------------------------

// Turns a Firestore error into an Error saveData.js understands: a full
// quota becomes a QuotaExceededError, everything else a plain error with the
// Firebase code kept on it.
function toStorageError(e) {
  const info = explainFirebaseError(e);
  const out = new Error(info.message);
  out.code = info.code;
  out.hint = info.hint;
  out.name = info.code === "resource-exhausted" ? "QuotaExceededError" : "CloudError";
  out.cause = e;
  return out;
}

// A storage backend (see saveData.js) that keeps its keys in
// users/{uid}/kv/{key}. The player must be signed in (ensureUser first).
export function createFirestoreBackend({ fb, getUid = () => currentUid(fb), collectionName = "kv" }) {
  const idOf = (key) => String(key).replace(/\//g, "%2F");

  async function context() {
    await fb.init();
    const uid = getUid();
    if (!uid) throw fbError("unauthenticated", "You are not signed in.");
    return { db: fb.sdk.db, f: fb.sdk.fsMod, uid };
  }
  async function guarded(fn) {
    try {
      return await fn(await context());
    } catch (e) {
      throw toStorageError(e);
    }
  }

  return {
    name: "firestore",
    persistent: true,
    get(key) {
      return guarded(async ({ db, f, uid }) => {
        const snap = await f.getDoc(f.doc(db, "users", uid, collectionName, idOf(key)));
        return snap.exists() ? snap.data().text : null;
      });
    },
    set(key, text) {
      return guarded(async ({ db, f, uid }) => {
        await f.setDoc(f.doc(db, "users", uid, collectionName, idOf(key)), { key: String(key), text: String(text), updatedAt: f.serverTimestamp() });
      });
    },
    remove(key) {
      return guarded(async ({ db, f, uid }) => {
        await f.deleteDoc(f.doc(db, "users", uid, collectionName, idOf(key)));
      });
    },
    // Every key that starts with prefix, using a range query on the key field
    // (no extra index needed).
    keys(prefix = "") {
      return guarded(async ({ db, f, uid }) => {
        const col = f.collection(db, "users", uid, collectionName);
        const q = prefix ? f.query(col, f.where("key", ">=", prefix), f.where("key", "<=", `${prefix}\uf8ff`)) : col;
        const snap = await f.getDocs(q);
        return snap.docs.map((d) => d.data().key).filter((k) => typeof k === "string").sort();
      });
    },
  };
}

// ---------------------------------------------------------------
// Local first, cloud in the background
// ---------------------------------------------------------------

// Reads and writes go to `local` (the browser) first, so the game is fast and
// works offline. Writes are copied to `cloud` in the background; if the cloud
// fails, onCloudError is told and nothing else happens. A key found only in
// the cloud (a new device) is copied down on first read.
//   mirror.flush() waits for the cloud writes that are still running.
export function createMirroredBackend({ local, cloud, onCloudError = () => {} }) {
  const pending = new Set();
  const background = (promise, what) => {
    const p = promise.catch((e) => onCloudError(e, what)).finally(() => pending.delete(p));
    pending.add(p);
    return p;
  };
  return {
    name: `${local.name}+${cloud.name}`,
    persistent: local.persistent,
    async get(key) {
      const here = await local.get(key);
      if (here !== null && here !== undefined) return here;
      try {
        const there = await cloud.get(key);
        if (there !== null && there !== undefined) {
          try {
            await local.set(key, there);
          } catch (e) {
            /* caching locally is only a convenience */
          }
        }
        return there ?? null;
      } catch (e) {
        onCloudError(e, "get");
        return null;
      }
    },
    async set(key, text) {
      await local.set(key, text); // a failure here is reported to the caller
      background(Promise.resolve().then(() => cloud.set(key, text)), "set");
    },
    async remove(key) {
      await local.remove(key);
      background(Promise.resolve().then(() => cloud.remove(key)), "remove");
    },
    async keys(prefix = "") {
      const [a, b] = await Promise.allSettled([local.keys(prefix), cloud.keys(prefix)]);
      if (b.status === "rejected") onCloudError(b.reason, "keys");
      if (a.status === "rejected") throw a.reason;
      return [...new Set([...a.value, ...(b.status === "fulfilled" ? b.value : [])])].sort();
    },
    flush() {
      return Promise.all([...pending]);
    },
  };
}

// ---------------------------------------------------------------
// Profile sync
// ---------------------------------------------------------------

// Joins the browser's profile and the cloud profile (use it after signing in,
// and now and then). Both are replaced by the merged result, which keeps every
// unlock and the best of every campaign result. If either profile cannot be
// READ, nothing is written, so a network failure can never erase anything.
//   localSaves, cloudSaves: saveData.js managers
// Returns { ok, profile, localSaved, cloudSaved } or { ok: false, code, reason }.
export async function syncProfiles(localSaves, cloudSaves) {
  const l = await localSaves.readProfile();
  if (!l.ok) return { ok: false, code: l.code, reason: "The profile on this device could not be read, so nothing was changed." };
  const c = await cloudSaves.readProfile();
  if (!c.ok) return { ok: false, code: c.code, reason: "The cloud profile could not be read, so nothing was changed." };
  const merged = mergeProfiles(l.profile, c.profile);
  const wl = await localSaves.saveProfile(merged);
  const wc = await cloudSaves.saveProfile(merged);
  const out = { ok: wl.ok && wc.ok, profile: merged, localSaved: wl.ok, cloudSaved: wc.ok };
  if (!wl.ok) Object.assign(out, { code: wl.code, reason: wl.reason });
  else if (!wc.ok) Object.assign(out, { code: wc.code, reason: wc.reason });
  return out;
}

// A save manager that writes to the browser first and mirrors to the cloud.
// Convenience for main.js once auth.js has signed the player in.
export function createCloudSaveManager({ fb, localBackend, onCloudError }) {
  const cloud = createFirestoreBackend({ fb });
  const mirror = createMirroredBackend({ local: localBackend, cloud, onCloudError });
  return { saves: createSaveManager({ backend: mirror }), cloudSaves: createSaveManager({ backend: cloud }), mirror };
}

// ---------------------------------------------------------------
// Security rules (paste into Firebase console -> Firestore -> Rules)
// ---------------------------------------------------------------
// Each player can read, write and delete only the documents under their own
// user id, and only well-formed ones: the three expected fields, a key under
// 200 characters and a text under 900,000 characters (a Firestore document
// may not exceed 1 MB). Everything else is closed. The match rules for
// multiplayer will be added when matchSync.js exists.
export const FIRESTORE_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    // A player's own saves and profile.
    match /users/{uid}/kv/{docId} {
      allow read, delete: if request.auth != null && request.auth.uid == uid;
      allow create, update: if request.auth != null && request.auth.uid == uid
        && request.resource.data.keys().hasOnly(['key', 'text', 'updatedAt'])
        && request.resource.data.key is string
        && request.resource.data.key.size() < 200
        && request.resource.data.text is string
        && request.resource.data.text.size() < 900000;
    }

    // Everything else is closed.
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
`;

// ---------------------------------------------------------------
// The self-check
// ---------------------------------------------------------------

// Walks through everything the game needs, against your real project, and
// reports each step: [{ step, ok, detail, hint }]. It signs in anonymously,
// writes a test document under your own user id, reads it back, searches for
// it, deletes it and confirms it is gone. It leaves nothing behind.
export async function runFirebaseCheck(fb) {
  const steps = [];
  const add = (step, ok, detail, hint = "") => steps.push({ step, ok, detail, hint });
  const fail = (step, e) => {
    const x = explainFirebaseError(e);
    add(step, false, x.message, x.hint);
  };

  if (!fb.isConfigured) {
    add("Configuration", false, "firebaseConfig.js still has placeholder values.", "Fill it in with your project's web config (see the instructions in that file).");
    return steps;
  }
  add("Configuration", true, `Project "${fb.config.projectId}"`);

  try {
    await fb.init();
    add("Load Firebase", true, `SDK ${SDK_VERSION} loaded`);
  } catch (e) {
    fail("Load Firebase", e);
    return steps;
  }

  let user;
  try {
    user = await ensureUser(fb);
    add("Anonymous sign-in", true, `Signed in as ${String(user.uid).slice(0, 6)}…`);
  } catch (e) {
    fail("Anonymous sign-in", e);
    return steps;
  }

  const backend = createFirestoreBackend({ fb });
  // (Firestore reserves ids that start and end with two underscores, so the
  // test key avoids that shape.)
  const key = `check-${Date.now()}`;
  const text = "check";
  try {
    await backend.set(key, text);
    add("Write to Firestore", true, "A test document was written");
  } catch (e) {
    fail("Write to Firestore", e.cause || e);
    return steps;
  }
  try {
    const back = await backend.get(key);
    add("Read from Firestore", back === text, back === text ? "The test document was read back" : "The document read back was different", back === text ? "" : "Check the security rules.");
  } catch (e) {
    fail("Read from Firestore", e.cause || e);
  }
  try {
    const found = await backend.keys("check-");
    add("Search by key prefix", found.includes(key), found.includes(key) ? "The prefix search works" : "The prefix search did not find the document");
  } catch (e) {
    fail("Search by key prefix", e.cause || e);
  }
  try {
    await backend.remove(key);
    const gone = (await backend.get(key)) === null;
    add("Delete", gone, gone ? "The test document was removed" : "The test document is still there");
  } catch (e) {
    fail("Delete", e.cause || e);
  }
  return steps;
}

// The check as text, one line per step.
export function describeCheck(steps) {
  const lines = steps.map((s) => `${s.ok ? "✓" : "✗"} ${s.step}: ${s.detail}${!s.ok && s.hint ? `\n    -> ${s.hint}` : ""}`);
  lines.push(steps.every((s) => s.ok) ? "\nEverything works." : "\nFix the first ✗ and run the check again.");
  return lines.join("\n");
}

// ---------------------------------------------------------------
// Self test (async: await firebaseSelfTest() in the browser console).
// It uses an in-memory stand-in for the SDK, so it needs no project.
// ---------------------------------------------------------------

import { createMemoryBackend, createProfile, unlock, completeMission, validateGame } from "./saveData.js";
import { generateWorldBattle } from "./mapGenerator.js";
import { createGame } from "./turnResolver.js";

// A shared in-memory "Firestore" for tests. Several fake SDKs (one per
// simulated player, see makeFakeSdk) can share one cloud. It behaves like the
// real thing where this project depends on it:
//   - serverTimestamp() becomes the cloud's clock (cloud.setTime / advance);
//   - transactions are optimistic: if something they read changed before they
//     commit, they run again (cloud.stats.retries counts that);
//   - live listeners (onSnapshot) hear about every committed write;
//   - documents under .../events/ can only be created, never changed
//     (the security rules do this for real).
// cloud.latency (ms) makes transactions slow enough to overlap in tests.
export function makeFakeCloud() {
  const store = new Map();
  const versions = new Map();
  const listeners = new Set();
  let clock = 1_000_000;
  const err = (code) => Object.assign(new Error(`fake ${code}`), { code });
  const resolveSentinels = (v) => {
    if (v && typeof v === "object") {
      if (v.__serverTimestamp) return clock;
      if (Array.isArray(v)) return v.map(resolveSentinels);
      const out = {};
      for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = resolveSentinels(x);
      return out;
    }
    return v;
  };
  const parentOf = (path) => path.slice(0, path.lastIndexOf("/"));
  const cloud = {
    store,
    versions,
    latency: 0,
    stats: { retries: 0, commits: 0 },
    now: () => clock,
    setTime(ms) {
      clock = ms;
    },
    advance(ms) {
      clock += ms;
      return clock;
    },
    // Writes one document (no notification: the caller notifies).
    put(path, data) {
      if (path.includes("/events/") && store.has(path)) throw err("permission-denied");
      store.set(path, resolveSentinels(data));
      versions.set(path, (versions.get(path) || 0) + 1);
    },
    merge(path, data) {
      const cur = store.get(path);
      if (cur === undefined) throw err("not-found");
      store.set(path, { ...cur, ...resolveSentinels(data) });
      versions.set(path, (versions.get(path) || 0) + 1);
    },
    drop(path) {
      store.delete(path);
      versions.set(path, (versions.get(path) || 0) + 1);
    },
    notify(paths) {
      for (const l of [...listeners]) if (paths.some((p) => l.matches(p))) Promise.resolve().then(l.run);
    },
    listeners,
    parentOf,
    err,
  };
  return cloud;
}

// A small in-memory stand-in for the three SDK files, with the same shapes
// the real SDK returns for the functions this project uses. Options:
//   importFails      loading the SDK fails (offline)
//   anonDisabled     anonymous sign-in is turned off in the console
//   failReads / failWrites   a Firestore error code to throw
//   uid              the id of the first anonymous user (default "uid_abcdef123")
//   google           { uid, email, displayName } of the Google account the
//                    player picks in the pop-up
//   googleLinkedTo   uid of an EXISTING player that already owns that Google
//                    account (linking then fails with credential-already-in-use)
//   popupError       an auth error code the pop-up fails with
//   noCredential     the conflict error carries no credential
//   credentialError  signInWithCredential fails with this code
// shared: a makeFakeCloud() to use instead of a private one, so that several
// simulated players talk to the same database.
export function makeFakeSdk(opts = {}, shared = null) {
  const cloud = shared || makeFakeCloud();
  const store = cloud.store;
  const listeners = [];
  const auth = { currentUser: null };
  const calls = { imports: [], signIns: 0, popups: 0, credentialSignIns: 0, signOuts: 0 };
  let anonCount = 0;
  const err = (code, extra = {}) => Object.assign(new Error(`fake ${code}`), { code }, extra);
  const notify = () => listeners.slice().forEach((cb) => Promise.resolve().then(() => cb(auth.currentUser)));
  const setUser = (u) => {
    auth.currentUser = u;
    notify();
  };
  const google = () => opts.google || { uid: "uid_google_1", email: "ana@example.com", displayName: "Ana" };
  const makeAnon = () => {
    anonCount++;
    return { uid: anonCount === 1 ? opts.uid || "uid_abcdef123" : `uid_anon_${anonCount}`, isAnonymous: true, providerData: [], displayName: null, email: null, photoURL: null };
  };
  const googleUser = (uid) => ({
    uid,
    isAnonymous: false,
    providerData: [{ providerId: "google.com", email: google().email, displayName: google().displayName }],
    displayName: google().displayName,
    email: google().email,
    photoURL: null,
  });
  class GoogleAuthProvider {
    constructor() {
      this.providerId = "google.com";
    }
    setCustomParameters(p) {
      this.params = p;
    }
    static credentialFromError(e) {
      return e && e.customData && e.customData.credential ? e.customData.credential : null;
    }
  }

  const appMod = { initializeApp: (cfg) => ({ cfg }), getApps: () => [], getApp: () => ({}) };
  const authMod = {
    getAuth: () => auth,
    GoogleAuthProvider,
    onAuthStateChanged: (a, cb) => {
      listeners.push(cb);
      Promise.resolve().then(() => cb(auth.currentUser));
      return () => {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    signInAnonymously: async () => {
      if (opts.anonDisabled) throw err("auth/operation-not-allowed");
      if (auth.currentUser && auth.currentUser.isAnonymous) return { user: auth.currentUser };
      calls.signIns++;
      const u = makeAnon();
      setUser(u);
      return { user: u };
    },
    // The pop-up functions start the pop-up SYNCHRONOUSLY (calls.popups goes up
    // before any await), like the real ones must for browsers to allow it.
    linkWithPopup: (user, provider) => {
      calls.popups++;
      return (async () => {
        if (opts.popupError) throw err(opts.popupError);
        if (opts.googleLinkedTo) {
          throw err("auth/credential-already-in-use", { customData: { email: google().email, credential: opts.noCredential ? null : { providerId: "google.com", token: "tok" } } });
        }
        user.isAnonymous = false;
        user.providerData = [{ providerId: "google.com", email: google().email, displayName: google().displayName }];
        user.displayName = google().displayName;
        user.email = google().email;
        setUser(user);
        return { user };
      })();
    },
    signInWithPopup: (a, provider) => {
      calls.popups++;
      return (async () => {
        if (opts.popupError) throw err(opts.popupError);
        const u = googleUser(opts.googleLinkedTo || google().uid);
        setUser(u);
        return { user: u };
      })();
    },
    signInWithCredential: async () => {
      calls.credentialSignIns++;
      if (opts.credentialError) throw err(opts.credentialError);
      const u = googleUser(opts.googleLinkedTo);
      setUser(u);
      return { user: u };
    },
    signOut: async () => {
      calls.signOuts++;
      setUser(null);
    },
  };

  const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const docSnap = (path) => {
    const v = store.get(path);
    return { exists: () => v !== undefined, data: () => copy(v), id: path.split("/").pop() };
  };
  const runQuery = (q) => {
    const col = q.col || q;
    const constraints = q.constraints || [];
    let docs = [...store.entries()]
      .filter(([p]) => p.startsWith(`${col.path}/`) && !p.slice(col.path.length + 1).includes("/"))
      .map(([p, v]) => ({ id: p.split("/").pop(), path: p, data: () => copy(v) }))
      .filter((d) => constraints.every((c) => (c.op === ">=" ? d.data()[c.field] >= c.value : c.op === "<=" ? d.data()[c.field] <= c.value : c.op === "==" ? d.data()[c.field] === c.value : true)));
    const order = constraints.find((c) => c.orderBy);
    if (order) {
      docs = docs.sort((a, b) => (a.data()[order.orderBy] < b.data()[order.orderBy] ? -1 : a.data()[order.orderBy] > b.data()[order.orderBy] ? 1 : 0));
      if (order.dir === "desc") docs.reverse();
    }
    return { docs };
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const fsMod = {
    getFirestore: () => ({ fake: true }),
    doc: (db, ...seg) => ({ path: seg.join("/"), isDoc: true }),
    collection: (db, ...seg) => ({ path: seg.join("/"), isCollection: true }),
    where: (field, op, value) => ({ field, op, value }),
    orderBy: (field, dir = "asc") => ({ orderBy: field, dir }),
    query: (col, ...constraints) => ({ col, constraints }),
    serverTimestamp: () => ({ __serverTimestamp: true }),
    getDoc: async (ref) => {
      if (opts.failReads) throw err(opts.failReads);
      return docSnap(ref.path);
    },
    setDoc: async (ref, data) => {
      if (opts.failWrites) throw err(opts.failWrites);
      cloud.put(ref.path, data);
      cloud.notify([ref.path]);
    },
    updateDoc: async (ref, data) => {
      if (opts.failWrites) throw err(opts.failWrites);
      cloud.merge(ref.path, data);
      cloud.notify([ref.path]);
    },
    deleteDoc: async (ref) => {
      if (opts.failWrites) throw err(opts.failWrites);
      cloud.drop(ref.path);
      cloud.notify([ref.path]);
    },
    getDocs: async (q) => {
      if (opts.failReads) throw err(opts.failReads);
      return runQuery(q);
    },
    // Live listener on a document or a query. The callback gets the current
    // state first and again after every committed change.
    onSnapshot: (target, cb, errCb) => {
      const isDoc = !!target.isDoc;
      const col = target.col || target;
      const listener = {
        matches: (path) => (isDoc ? path === target.path : cloud.parentOf(path) === col.path),
        run: () => {
          if (opts.failReads) {
            if (errCb) errCb(err(opts.failReads));
            return;
          }
          cb(isDoc ? docSnap(target.path) : runQuery(target));
        },
      };
      cloud.listeners.add(listener);
      Promise.resolve().then(listener.run);
      return () => cloud.listeners.delete(listener);
    },
    // Optimistic transaction: if anything it read changed before it commits,
    // the function runs again.
    runTransaction: async (db, fn) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const reads = new Map();
        const writes = [];
        const tx = {
          get: async (ref) => {
            if (opts.failReads) throw err(opts.failReads);
            reads.set(ref.path, cloud.versions.get(ref.path) || 0);
            const snap = docSnap(ref.path);
            if (cloud.latency > 0) await sleep(cloud.latency);
            return snap;
          },
          set: (ref, data) => {
            writes.push({ op: "set", path: ref.path, data });
            return tx;
          },
          update: (ref, data) => {
            writes.push({ op: "update", path: ref.path, data });
            return tx;
          },
        };
        const result = await fn(tx);
        // Commit: everything below is synchronous, so nothing can slip in between.
        if ([...reads].some(([p, ver]) => (cloud.versions.get(p) || 0) !== ver)) {
          cloud.stats.retries++;
          continue;
        }
        if (opts.failWrites && writes.length > 0) throw err(opts.failWrites);
        for (const w of writes) {
          if (w.op === "set") cloud.put(w.path, w.data);
          else cloud.merge(w.path, w.data);
        }
        cloud.stats.commits++;
        cloud.notify(writes.map((w) => w.path));
        return result;
      }
      throw err("aborted");
    },
  };
  const importer = async (url) => {
    calls.imports.push(url);
    if (opts.importFails) throw new Error("Failed to fetch");
    return url.endsWith("firebase-app.js") ? appMod : url.endsWith("firebase-auth.js") ? authMod : fsMod;
  };
  return { importer, store, auth, calls, setUser, cloud };
}

export async function firebaseSelfTest() {
  const eq = (actual, expected, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`firebaseSelfTest "${label}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  };
  const real = { apiKey: "AIzaFakeKey", authDomain: "demo.firebaseapp.com", projectId: "demo", appId: "1:2:web:3" };

  // --- Configuration ---
  eq(isConfigured(firebaseConfig), false, "the shipped config is a template");
  eq(isConfigured(real), true, "a filled-in config");
  eq(isConfigured({ ...real, apiKey: "" }), false, "an empty value");
  eq(isConfigured({ ...real, projectId: "YOUR_PROJECT_ID" }), false, "a placeholder");
  eq(isConfigured(null), false, "nothing");
  eq(sdkUrl("auth", "1.2.3"), "https://www.gstatic.com/firebasejs/1.2.3/firebase-auth.js", "SDK address");

  // --- The controller ---
  const none = createFirebase({ config: firebaseConfig, importer: async () => ({}) });
  eq(none.status, "unconfigured", "unconfigured status");
  let caught = null;
  try {
    await none.init();
  } catch (e) {
    caught = e;
  }
  eq(caught && caught.code, "unconfigured", "init explains that nothing is configured");

  const bad = makeFakeSdk({ importFails: true });
  const offline = createFirebase({ config: real, importer: bad.importer });
  eq(offline.status, "idle", "idle before the first use");
  caught = null;
  try {
    await offline.init();
  } catch (e) {
    caught = e;
  }
  eq([caught.code, offline.status], ["sdk_unavailable", "failed"], "a failed download is reported, not thrown away");
  eq(explainFirebaseError(caught).retryable, true, "and it can be retried");

  const fake = makeFakeSdk();
  const fb = createFirebase({ config: real, importer: fake.importer });
  const both = await Promise.all([fb.init(), fb.init()]);
  eq([fb.status, both[0] === both[1], fake.calls.imports.length], ["ready", true, 3], "init loads the three files once, even when called twice");
  eq(fake.calls.imports.every((u) => u.startsWith("https://www.gstatic.com/firebasejs/")), true, "from Google's CDN");
  // After a failure a later attempt works
  let flaky = true;
  const retry = createFirebase({ config: real, importer: async (u) => (flaky ? Promise.reject(new Error("offline")) : fake.importer(u)) });
  await retry.init().catch(() => {});
  flaky = false;
  await retry.init();
  eq(retry.status, "ready", "trying again after a failure works");

  // --- Signing in ---
  eq(currentUid(fb), null, "nobody signed in yet");
  const user = await ensureUser(fb);
  eq([user.uid, currentUid(fb), fake.calls.signIns], ["uid_abcdef123", "uid_abcdef123", 1], "anonymous sign-in");
  await ensureUser(fb);
  eq(fake.calls.signIns, 1, "an existing user is reused");
  const off = makeFakeSdk({ anonDisabled: true });
  const fbOff = createFirebase({ config: real, importer: off.importer });
  caught = null;
  try {
    await ensureUser(fbOff);
  } catch (e) {
    caught = e;
  }
  eq(explainFirebaseError(caught).hint.includes("Authentication"), true, "a disabled sign-in method comes with a hint");

  // --- The Firestore backend ---
  const cloud = createFirestoreBackend({ fb });
  await cloud.set("app:profile", "{}");
  await cloud.set("app:save:auto", "AAA");
  await cloud.set("app:save:slot1", "BBB");
  await cloud.set("other:x", "CCC");
  eq([await cloud.get("app:save:auto"), await cloud.get("missing")], ["AAA", null], "get");
  eq(await cloud.keys("app:save:"), ["app:save:auto", "app:save:slot1"], "a prefix search finds the right keys");
  eq((await cloud.keys("")).length, 4, "no prefix lists everything");
  eq([...fake.store.keys()].every((p) => p.startsWith("users/uid_abcdef123/kv/")), true, "data lives under the player's own id");
  eq(Object.keys(fake.store.get("users/uid_abcdef123/kv/app:profile")).sort(), ["key", "text", "updatedAt"], "documents have exactly the fields the rules allow");
  await cloud.set("app:save:auto", "AAA2");
  eq(await cloud.get("app:save:auto"), "AAA2", "overwrite");
  await cloud.remove("app:save:slot1");
  eq(await cloud.get("app:save:slot1"), null, "remove");
  await cloud.set("a/b", "slash");
  eq(await cloud.get("a/b"), "slash", "keys with a slash are safe");
  // Not signed in
  const signedOut = createFirestoreBackend({ fb, getUid: () => null });
  caught = null;
  try {
    await signedOut.get("x");
  } catch (e) {
    caught = e;
  }
  eq(caught.code, "unauthenticated", "a signed-out player cannot use the cloud");
  // Errors become storage errors
  const denied = makeFakeSdk({ failWrites: "permission-denied" });
  const fbDenied = createFirebase({ config: real, importer: denied.importer });
  await ensureUser(fbDenied);
  caught = null;
  try {
    await createFirestoreBackend({ fb: fbDenied }).set("k", "v");
  } catch (e) {
    caught = e;
  }
  eq([caught.code, caught.hint.includes("rules")], ["permission-denied", true], "permission errors explain the rules");
  const full = makeFakeSdk({ failWrites: "resource-exhausted" });
  const fbFull = createFirebase({ config: real, importer: full.importer });
  await ensureUser(fbFull);
  caught = null;
  try {
    await createFirestoreBackend({ fb: fbFull }).set("k", "v");
  } catch (e) {
    caught = e;
  }
  eq(caught.name, "QuotaExceededError", "a full quota looks like a full browser to saveData.js");

  // --- saveData.js on top of Firestore ---
  const game = createGame({ map: generateWorldBattle({ seed: "fb", mode: "ai", players: [{ ownerId: "p1" }] }) });
  const cloudSaves = createSaveManager({ backend: createFirestoreBackend({ fb }) });
  eq((await cloudSaves.saveGame("auto", game)).ok, true, "a game saves to the cloud");
  eq(JSON.stringify((await cloudSaves.loadGame("auto")).game), JSON.stringify(game), "and loads back identical");
  eq((await cloudSaves.listGames()).map((m) => m.slot), ["auto"], "the slot list works on the cloud");
  const failing = createSaveManager({ backend: createFirestoreBackend({ fb: fbFull }) });
  eq((await failing.saveGame("auto", game)).code, "quota", "a cloud quota error is reported, not thrown");

  // --- Local first, cloud in the background ---
  const reported = [];
  const local = createMemoryBackend();
  const mirror = createMirroredBackend({ local, cloud: createFirestoreBackend({ fb }), onCloudError: (e, w) => reported.push(w) });
  await mirror.set("m:1", "one");
  eq(await local.get("m:1"), "one", "written locally first");
  await mirror.flush();
  eq(await cloud.get("m:1"), "one", "and copied to the cloud");
  await cloud.set("m:2", "from another device");
  eq(await mirror.get("m:2"), "from another device", "a key only in the cloud is found");
  eq(await local.get("m:2"), "from another device", "and cached locally");
  eq(await mirror.keys("m:"), ["m:1", "m:2"], "keys from both sides");
  await mirror.remove("m:1");
  await mirror.flush();
  eq([await local.get("m:1"), await cloud.get("m:1")], [null, null], "removed on both sides");
  // The cloud fails: the game does not care
  const dead = makeFakeSdk({ failWrites: "unavailable", failReads: "unavailable" });
  const fbDead = createFirebase({ config: real, importer: dead.importer });
  await ensureUser(fbDead);
  const reported2 = [];
  const mirror2 = createMirroredBackend({ local: createMemoryBackend(), cloud: createFirestoreBackend({ fb: fbDead }), onCloudError: (e, w) => reported2.push(w) });
  await mirror2.set("k", "v");
  await mirror2.flush();
  eq(await mirror2.get("k"), "v", "offline: local data is still there");
  eq(await mirror2.get("never"), null, "offline: a missing key is just missing");
  eq(await mirror2.keys(""), ["k"], "offline: keys still work");
  eq(reported2.includes("set") && reported2.includes("get") && reported2.includes("keys"), true, "cloud failures are reported, not thrown");
  const gameOnMirror = createSaveManager({ backend: mirror2 });
  eq((await gameOnMirror.saveGame("auto", game)).ok, true, "a game saves fine while the cloud is down");

  // --- Profile sync ---
  const localSaves = createSaveManager({ backend: createMemoryBackend() });
  const cloudOnly = createSaveManager({ backend: createFirestoreBackend({ fb }) });
  await localSaves.saveProfile(completeMission(unlock(createProfile(5), "unlock_archers", 6), "m1", { stars: 1, turn: 20 }, 6));
  await cloudOnly.saveProfile(completeMission(unlock(createProfile(1), "unlock_other", 2), "m1", { stars: 3, turn: 15 }, 2));
  const sync = await syncProfiles(localSaves, cloudOnly);
  eq([sync.ok, sync.localSaved, sync.cloudSaved], [true, true, true], "profiles synced");
  eq(sync.profile.unlocks, ["unlock_archers", "unlock_other"], "nothing was lost");
  eq(sync.profile.campaign.completed.m1, { stars: 3, bestTurn: 15 }, "the best result of each side");
  eq((await localSaves.loadProfile()).unlocks, (await cloudOnly.loadProfile()).unlocks, "both sides now agree");
  // A cloud that cannot be read leaves everything alone
  const unreadable = createSaveManager({ backend: createFirestoreBackend({ fb: fbDead }) });
  const before = JSON.stringify(await localSaves.loadProfile());
  const stopped = await syncProfiles(localSaves, unreadable);
  eq([stopped.ok, stopped.code], [false, "unavailable"], "an unreadable cloud stops the sync");
  eq(JSON.stringify(await localSaves.loadProfile()), before, "and changes nothing");

  // --- Error explanations ---
  eq(explainFirebaseError({ code: "auth/unauthorized-domain" }).hint.includes("github.io"), true, "unauthorized domain hint");
  eq(explainFirebaseError({ code: "firestore/permission-denied" }).code, "permission-denied", "the firestore/ prefix is ignored");
  eq(explainFirebaseError({ code: "unavailable" }).retryable, true, "unavailable can be retried");
  eq(explainFirebaseError({ code: "permission-denied" }).retryable, false, "permission errors cannot");
  eq(explainFirebaseError(new Error("weird")).code, "unknown", "unknown errors are still explained");
  eq(explainFirebaseError({ message: "API key not valid. Please pass a valid API key." }).code, "auth/api-key-not-valid", "an invalid API key message is recognized");

  // --- The rules ---
  eq(FIRESTORE_RULES.includes("request.auth.uid == uid") && FIRESTORE_RULES.includes("hasOnly(['key', 'text', 'updatedAt'])") && FIRESTORE_RULES.includes("allow read, write: if false"), true, "the rules lock everything but the player's own data");

  // --- The self-check against a working project and broken ones ---
  const good = await runFirebaseCheck(createFirebase({ config: real, importer: makeFakeSdk().importer }));
  eq(good.every((s) => s.ok) && good.length === 7, true, "the check passes on a working project");
  eq(describeCheck(good).endsWith("Everything works."), true, "and says so");
  const unconfiguredCheck = await runFirebaseCheck(createFirebase({ config: firebaseConfig }));
  eq([unconfiguredCheck.length, unconfiguredCheck[0].ok], [1, false], "the check explains an empty config");
  const noAnon = await runFirebaseCheck(createFirebase({ config: real, importer: makeFakeSdk({ anonDisabled: true }).importer }));
  eq([noAnon[noAnon.length - 1].step, noAnon[noAnon.length - 1].ok, noAnon[noAnon.length - 1].hint.includes("Anonymous")], ["Anonymous sign-in", false, true], "the check points at disabled anonymous sign-in");
  const noRules = await runFirebaseCheck(createFirebase({ config: real, importer: makeFakeSdk({ failWrites: "permission-denied" }).importer }));
  eq(noRules[noRules.length - 1].step === "Write to Firestore" && noRules[noRules.length - 1].hint.includes("rules"), true, "the check points at the security rules");
  eq(describeCheck(noRules).includes("Fix the first ✗"), true, "and tells you what to do next");
  const noNet = await runFirebaseCheck(createFirebase({ config: real, importer: makeFakeSdk({ importFails: true }).importer }));
  eq(noNet[noNet.length - 1].step, "Load Firebase", "the check reports a failed download");

  // The profile and a validated game are plain JSON, so Firestore text is safe
  eq(validateGame(game), [], "the game used above is valid");
  return true;
}

export default {
  SDK_VERSION,
  sdkUrl,
  isConfigured,
  explainFirebaseError,
  createFirebase,
  getFirebase,
  authReady,
  ensureUser,
  currentUid,
  createFirestoreBackend,
  createMirroredBackend,
  syncProfiles,
  createCloudSaveManager,
  FIRESTORE_RULES,
  runFirebaseCheck,
  describeCheck,
  makeFakeCloud,
  makeFakeSdk,
  firebaseSelfTest,
};
