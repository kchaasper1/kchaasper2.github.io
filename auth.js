// auth.js
// Who is playing: starts every player as an anonymous GUEST, and lets them
// upgrade to a GOOGLE account without losing anything. No graphics: it keeps
// the account state and does the sign-in work; main.js draws the account
// section of the menu from it (describeAccount gives the texts).
//
// ---------------------------------------------------------------
// HOW IT WORKS
// ---------------------------------------------------------------
//  START. start() connects to Firebase and signs the player in anonymously.
//    The same browser keeps the same guest between visits, so their cloud
//    data is always there. With no Firebase set up, or no connection, the
//    game just runs in offline mode (status "unconfigured" or "offline") and
//    start() can be tried again later (retry).
//
//  UPGRADE. signInWithGoogle() opens Google's pop-up and LINKS the Google
//    account to the guest. The player id stays the same, so the cloud data
//    stays where it is: nothing is lost, nothing needs to be copied.
//
//  THE PLAYER ALREADY HAS A GOOGLE ACCOUNT. If that Google account was
//    already used (for example, on another device), it cannot be linked to
//    a second player. The player may then SWITCH to the existing account. This
//    device's progress is MERGED into it (unlocks joined, best results kept,
//    saveData.mergeProfiles), and the guest's cloud data is left untouched.
//    Pass confirmSwitch to ask the player first ("This Google account is
//    already used. Sign in with it?"); without it the switch happens at once.
//
//  SIGN OUT. signOut() returns to a fresh guest (a new anonymous player). The
//    data on this device stays unless forgetLocal is true (for a shared
//    computer): then every save and the profile on this device are deleted.
//
//  SYNC. After a start or a sign-in, the profile on this device and the one in
//    the cloud are joined (firebase.syncProfiles). If either cannot be read,
//    nothing is written. syncNow() does it on demand.
//
// POP-UPS AND BROWSERS
//  Browsers only allow a pop-up that starts straight from a click.
//  signInWithGoogle() therefore opens the pop-up before any waiting, and
//  refuses to start (code "not_ready") if Firebase is not connected yet,
//  instead of risking a blocked pop-up: connect early with start() when the
//  game opens, and call signInWithGoogle() directly from the button's click
//  handler. The pop-up flow is also what Firebase recommends for apps hosted
//  outside Firebase, like this one on GitHub Pages.
//
// RESULTS
//  Actions return { ok: true, kind, user, sync? } or
//  { ok: false, code, message, hint, retryable, cancelled }. cancelled is true
//  when the player simply closed the pop-up (show no error then).
//  kind is "linked" (guest upgraded), "signed_in", "switched" (to an
//  existing account) or "already".
//
// STATE (getState / subscribe)
//  { status: "unconfigured" | "connecting" | "offline" | "error" | "ready",
//    busy,                       true while a pop-up is open
//    user: null | { uid, isAnonymous, displayName, email, photoURL, providers },
//    error: null | { code, message, hint, retryable } }

import { ensureUser, createFirestoreBackend, syncProfiles, explainFirebaseError } from "./firebase.js";
import { createSaveManager } from "./saveData.js";

const CANCELLED = new Set(["auth/popup-closed-by-user", "auth/cancelled-popup-request"]);
const OFFLINE = new Set(["sdk_unavailable", "auth/network-request-failed", "unavailable"]);

function userInfo(u) {
  return {
    uid: u.uid,
    isAnonymous: !!u.isAnonymous,
    displayName: u.displayName || null,
    email: u.email || null,
    photoURL: u.photoURL || null,
    providers: (u.providerData || []).map((p) => p.providerId),
  };
}

function failure(code, message, retryable = false, extra = {}) {
  return { ok: false, code, message, hint: "", retryable, cancelled: false, ...extra };
}

function fromError(e) {
  const x = explainFirebaseError(e);
  return { ok: false, code: x.code, message: x.message, hint: x.hint, retryable: x.retryable, cancelled: CANCELLED.has(x.code) };
}

// ---------------------------------------------------------------
// Texts for the account section of the menu (pure)
// ---------------------------------------------------------------

// { title, detail, canUpgrade, canSignOut, canRetry }
export function describeAccount(state) {
  switch (state.status) {
    case "unconfigured":
      return { title: "Offline mode", detail: "Cloud features are not set up. Your progress is saved on this device only.", canUpgrade: false, canSignOut: false, canRetry: false };
    case "connecting":
      return { title: "Connecting…", detail: "", canUpgrade: false, canSignOut: false, canRetry: false };
    case "offline":
      return { title: "Offline", detail: "Your progress is saved on this device and will sync when the connection returns.", canUpgrade: false, canSignOut: false, canRetry: true };
    case "error":
      return { title: "Sign-in problem", detail: [state.error && state.error.message, state.error && state.error.hint].filter(Boolean).join(" "), canUpgrade: false, canSignOut: false, canRetry: !!(state.error && state.error.retryable) };
    default:
      break;
  }
  const u = state.user;
  if (!u) return { title: "Not signed in", detail: "", canUpgrade: false, canSignOut: false, canRetry: true };
  if (u.isAnonymous) {
    return { title: "Playing as a guest", detail: "Sign in with Google to keep your progress on any device.", canUpgrade: !state.busy, canSignOut: false, canRetry: false };
  }
  const who = u.displayName || u.email || "your Google account";
  return { title: `Signed in as ${who}`, detail: "Your progress is saved to your Google account.", canUpgrade: false, canSignOut: !state.busy, canRetry: false };
}

// ---------------------------------------------------------------
// The controller
// ---------------------------------------------------------------

// fb          a firebase.js controller (createFirebase / getFirebase)
// localSaves  the saveData.js manager for this device (for syncing the profile)
// autoSync    sync the profile after start and after signing in (default true)
export function createAuth({ fb, localSaves = null, autoSync = true }) {
  let state = { status: fb.isConfigured ? "connecting" : "unconfigured", busy: false, user: null, error: null };
  const listeners = new Set();
  let unsubscribe = null;
  let expecting = 0; // sign-in changes we are causing ourselves
  let starting = null;
  let cloudSaves = null;
  let destroyed = false;

  function set(patch) {
    state = { ...state, ...patch };
    for (const l of [...listeners]) {
      try {
        l(state);
      } catch (e) {
        /* a broken listener must not break sign-in */
      }
    }
  }

  function getCloudSaves() {
    if (!cloudSaves) cloudSaves = createSaveManager({ backend: createFirestoreBackend({ fb }) });
    return cloudSaves;
  }

  // Joins this device's profile with the cloud's.
  async function syncNow() {
    if (!localSaves) return failure("no_local", "There is no local save manager to sync.");
    if (!fb.sdk || !fb.sdk.auth.currentUser) return failure("not_ready", "Not connected yet.", true);
    try {
      return await syncProfiles(localSaves, getCloudSaves());
    } catch (e) {
      return fromError(e);
    }
  }

  // Follows sign-ins and sign-outs, including ones made in another tab.
  function watch() {
    if (unsubscribe || !fb.sdk || destroyed) return;
    unsubscribe = fb.sdk.authMod.onAuthStateChanged(fb.sdk.auth, (u) => {
      if (destroyed) return;
      if (u) {
        set({ user: userInfo(u), status: "ready", error: null });
        return;
      }
      set({ user: null });
      // Signed out somewhere else: become a guest again.
      if (expecting === 0 && !state.busy) {
        ensureUser(fb).catch((e) => {
          const x = explainFirebaseError(e);
          set({ status: OFFLINE.has(x.code) ? "offline" : "error", error: x });
        });
      }
    });
  }

  function start() {
    if (!fb.isConfigured) {
      set({ status: "unconfigured" });
      return Promise.resolve(state);
    }
    if (starting) return starting;
    starting = (async () => {
      set({ status: "connecting", error: null });
      try {
        const user = await ensureUser(fb);
        watch();
        set({ status: "ready", user: userInfo(user), error: null });
        if (autoSync && localSaves) await syncNow(); // best effort: a failed sync changes nothing
      } catch (e) {
        const x = explainFirebaseError(e);
        set({ status: OFFLINE.has(x.code) ? "offline" : "error", error: x, user: null });
      } finally {
        starting = null;
      }
      return state;
    })();
    return starting;
  }

  async function afterSignIn(user, kind) {
    set({ user: userInfo(user), status: "ready", busy: false, error: null });
    const result = { ok: true, kind, user: state.user };
    if (autoSync && localSaves) result.sync = await syncNow();
    return result;
  }

  // The Google account already belongs to another player.
  async function resolveConflict(e, confirmSwitch) {
    const { auth, authMod } = fb.sdk;
    const credential = authMod.GoogleAuthProvider.credentialFromError(e);
    if (!credential) {
      set({ busy: false });
      return failure("no_credential", "That Google account already belongs to another player and could not be used to sign in. Please try again.");
    }
    if (confirmSwitch) {
      let yes = false;
      try {
        yes = await confirmSwitch({ email: (e.customData && e.customData.email) || null });
      } catch (err) {
        yes = false;
      }
      if (!yes) {
        set({ busy: false });
        return { ok: false, code: "cancelled", message: "Sign-in cancelled.", hint: "", retryable: false, cancelled: true };
      }
    }
    expecting++;
    try {
      const cred = await authMod.signInWithCredential(auth, credential);
      return await afterSignIn(cred.user, "switched"); // merges this device's progress into the account
    } catch (e2) {
      set({ busy: false });
      return fromError(e2);
    } finally {
      expecting = Math.max(0, expecting - 1);
    }
  }

  async function finishGoogle(popup, wasAnonymous, confirmSwitch) {
    try {
      const cred = await popup;
      return await afterSignIn(cred.user, wasAnonymous ? "linked" : "signed_in");
    } catch (e) {
      if (e && e.code === "auth/credential-already-in-use") return resolveConflict(e, confirmSwitch);
      set({ busy: false });
      return fromError(e);
    }
  }

  // Call this straight from the button's click handler (see POP-UPS above).
  // Everything before the pop-up opens is synchronous on purpose.
  function signInWithGoogle({ confirmSwitch } = {}) {
    if (!fb.isConfigured) return Promise.resolve(failure("unconfigured", "Cloud sign-in is not set up."));
    if (!fb.sdk) return Promise.resolve(failure("not_ready", "Still connecting. Try again in a moment.", true));
    if (state.busy) return Promise.resolve(failure("busy", "A sign-in is already in progress."));
    const { auth, authMod } = fb.sdk;
    const user = auth.currentUser;
    if (user && !user.isAnonymous && userInfo(user).providers.includes("google.com")) {
      return Promise.resolve({ ok: true, kind: "already", user: userInfo(user) });
    }
    const wasAnonymous = !!(user && user.isAnonymous);
    const provider = new authMod.GoogleAuthProvider();
    if (provider.setCustomParameters) provider.setCustomParameters({ prompt: "select_account" });
    set({ busy: true });
    let popup;
    try {
      popup = wasAnonymous ? authMod.linkWithPopup(user, provider) : authMod.signInWithPopup(auth, provider);
    } catch (e) {
      set({ busy: false });
      return Promise.resolve(fromError(e));
    }
    return finishGoogle(popup, wasAnonymous, confirmSwitch);
  }

  // Back to a fresh guest. forgetLocal also deletes everything saved on this
  // device (for a shared computer).
  async function signOut({ forgetLocal = false } = {}) {
    if (!fb.sdk) return failure("not_ready", "Not connected.", true);
    const { auth, authMod } = fb.sdk;
    set({ busy: true });
    expecting++;
    try {
      await authMod.signOut(auth);
      if (forgetLocal && localSaves) await localSaves.clearAll();
      const user = await ensureUser(fb);
      set({ user: userInfo(user), status: "ready", busy: false, error: null });
      return { ok: true, user: state.user };
    } catch (e) {
      set({ busy: false });
      return fromError(e);
    } finally {
      expecting = Math.max(0, expecting - 1);
    }
  }

  return {
    start,
    retry: start,
    signInWithGoogle,
    signOut,
    syncNow,
    getCloudSaves,
    getState: () => state,
    describe: () => describeAccount(state),
    // Calls listener(state) on every change. Returns a function that stops it.
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      destroyed = true;
      if (unsubscribe) unsubscribe();
      unsubscribe = null;
      listeners.clear();
    },
  };
}

// ---------------------------------------------------------------
// Self test (async: await authSelfTest() in the browser console).
// It uses the in-memory stand-in for the Firebase SDK.
// ---------------------------------------------------------------

import { createFirebase, makeFakeSdk } from "./firebase.js";
import { createMemoryBackend, createProfile, unlock, completeMission, FORMAT, VERSION } from "./saveData.js";

export async function authSelfTest() {
  const eq = (actual, expected, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`authSelfTest "${label}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const real = { apiKey: "AIzaFakeKey", authDomain: "demo.firebaseapp.com", projectId: "demo", appId: "1:2:web:3" };
  const newLocal = () => createSaveManager({ backend: createMemoryBackend() });
  const mk = (opts = {}, localSaves = null) => {
    const fake = makeFakeSdk(opts);
    const fb = createFirebase({ config: real, importer: fake.importer });
    return { fake, fb, auth: createAuth({ fb, localSaves }) };
  };
  const cloudProfile = (fake, uid) => {
    const doc = fake.store.get(`users/${uid}/kv/worldbattle:profile`);
    return doc ? JSON.parse(doc.text).data : null;
  };
  const putCloudProfile = (fake, uid, profile) => {
    fake.store.set(`users/${uid}/kv/worldbattle:profile`, {
      key: "worldbattle:profile",
      text: JSON.stringify({ format: FORMAT, version: VERSION, kind: "profile", savedAt: 1, data: profile }),
    });
  };

  // --- Not set up ---
  const none = createAuth({ fb: createFirebase({ config: { apiKey: "YOUR_API_KEY" } }) });
  eq(none.getState().status, "unconfigured", "unconfigured status");
  eq((await none.start()).status, "unconfigured", "start does nothing without a config");
  eq((await none.signInWithGoogle()).code, "unconfigured", "no Google sign-in without a config");
  eq(none.describe().title, "Offline mode", "offline mode text");

  // --- Starting as a guest ---
  const ls = newLocal();
  await ls.saveProfile(unlock(createProfile(1), "unlock_archers", 2));
  const a = mk({}, ls);
  eq(a.auth.getState().status, "connecting", "connecting before start");
  eq((await a.auth.signInWithGoogle()).code, "not_ready", "Google sign-in waits until Firebase is connected");
  eq(a.fake.calls.popups, 0, "and no pop-up was opened");
  const seen = [];
  a.auth.subscribe((s) => seen.push(s.status));
  const st = await a.auth.start();
  eq([st.status, st.user.isAnonymous, st.user.uid, a.fake.calls.signIns], ["ready", true, "uid_abcdef123", 1], "start signs in as a guest");
  eq(seen.includes("ready"), true, "listeners hear about it");
  eq(a.auth.describe().canUpgrade, true, "a guest can upgrade");
  eq(cloudProfile(a.fake, "uid_abcdef123").unlocks, ["unlock_archers"], "the guest's cloud profile was synced from this device");
  await a.auth.start();
  eq(a.fake.calls.signIns, 1, "starting twice does not sign in twice");

  // --- Linking Google to the guest ---
  const pending = a.auth.signInWithGoogle();
  eq(a.fake.calls.popups, 1, "the pop-up opens immediately, before any waiting");
  eq(a.auth.getState().busy, true, "busy while the pop-up is open");
  eq((await a.auth.signInWithGoogle()).code, "busy", "a second click is refused while busy");
  const linked = await pending;
  eq([linked.ok, linked.kind, linked.user.uid, linked.user.isAnonymous, linked.user.email], [true, "linked", "uid_abcdef123", false, "ana@example.com"], "the guest was upgraded and kept the same id");
  eq([linked.sync.ok, a.auth.getState().busy], [true, false], "synced, no longer busy");
  eq(a.auth.describe().title, "Signed in as Ana", "account text after linking");
  eq([a.auth.describe().canSignOut, a.auth.describe().canUpgrade], [true, false], "can sign out, cannot upgrade again");
  const again = await a.auth.signInWithGoogle();
  eq([again.kind, a.fake.calls.popups], ["already", 1], "already signed in: no second pop-up");

  // --- Sign out ---
  const out = await a.auth.signOut();
  eq([out.ok, out.user.isAnonymous, out.user.uid !== "uid_abcdef123"], [true, true, true], "sign out returns a fresh guest");
  eq((await ls.loadProfile()).unlocks, ["unlock_archers"], "this device's data stays");
  const b = mk({}, ls);
  await b.auth.start();
  await b.auth.signInWithGoogle();
  const forget = await b.auth.signOut({ forgetLocal: true });
  eq([forget.ok, (await ls.loadProfile()).unlocks], [true, []], "forgetLocal wipes this device's data");

  // --- Pop-up problems ---
  for (const [code, cancelled, retryable] of [["auth/popup-blocked", false, false], ["auth/popup-closed-by-user", true, false], ["auth/network-request-failed", false, true]]) {
    const c = mk({ popupError: code }, newLocal());
    await c.auth.start();
    const res = await c.auth.signInWithGoogle();
    eq([res.ok, res.code, res.cancelled, res.retryable], [false, code, cancelled, retryable], `pop-up error ${code}`);
    eq([c.auth.getState().busy, c.auth.getState().user.isAnonymous], [false, true], `still a guest after ${code}`);
  }
  const blocked = mk({ popupError: "auth/popup-blocked" });
  await blocked.auth.start();
  eq((await blocked.auth.signInWithGoogle()).hint.includes("pop-ups"), true, "a blocked pop-up says what to do");

  // --- The Google account already belongs to another player ---
  const existing = "uid_existing_9";
  const setup = async (extra = {}) => {
    const local = newLocal();
    await local.saveProfile(completeMission(unlock(createProfile(5), "unlock_archers", 6), "m1", { stars: 1, turn: 20 }, 6));
    const x = mk({ googleLinkedTo: existing, ...extra }, local);
    await x.auth.start();
    putCloudProfile(x.fake, existing, completeMission(unlock(createProfile(1), "unlock_other", 2), "m1", { stars: 3, turn: 15 }, 2));
    return { ...x, local };
  };
  const c1 = await setup();
  let asked = null;
  const declined = await c1.auth.signInWithGoogle({ confirmSwitch: async (info) => { asked = info.email; return false; } });
  eq([declined.ok, declined.cancelled, c1.auth.getState().user.uid, asked], [false, true, "uid_abcdef123", "ana@example.com"], "declining keeps the guest and asks with the email");
  eq(c1.auth.getState().busy, false, "not busy after declining");
  const sw = await c1.auth.signInWithGoogle({ confirmSwitch: async () => true });
  eq([sw.ok, sw.kind, c1.auth.getState().user.uid, c1.fake.calls.credentialSignIns], [true, "switched", existing, 1], "switching signs in to the existing account");
  eq(cloudProfile(c1.fake, existing).unlocks, ["unlock_archers", "unlock_other"], "this device's progress was merged into the account");
  eq(cloudProfile(c1.fake, existing).campaign.completed.m1, { stars: 3, bestTurn: 15 }, "keeping the best results");
  eq((await c1.local.loadProfile()).unlocks, ["unlock_archers", "unlock_other"], "and the device got the account's progress");
  eq(c1.fake.store.has("users/uid_abcdef123/kv/worldbattle:profile"), true, "the guest's cloud data was left untouched");
  const c2 = await setup();
  const auto = await c2.auth.signInWithGoogle();
  eq([auto.ok, auto.kind], [true, "switched"], "without confirmSwitch the switch happens at once");
  const c3 = await setup({ noCredential: true });
  const noCred = await c3.auth.signInWithGoogle();
  eq([noCred.ok, noCred.code, c3.auth.getState().busy, c3.auth.getState().user.isAnonymous], [false, "no_credential", false, true], "a conflict without a credential fails cleanly");
  const c4 = await setup({ credentialError: "auth/network-request-failed" });
  const netFail = await c4.auth.signInWithGoogle();
  eq([netFail.ok, netFail.retryable, c4.auth.getState().busy], [false, true, false], "a failure while switching is reported");

  // --- Problems at start ---
  const noAnon = mk({ anonDisabled: true });
  const sa = await noAnon.auth.start();
  eq([sa.status, noAnon.auth.describe().detail.includes("Anonymous")], ["error", true], "disabled anonymous sign-in is explained");
  let flaky = true;
  const fake2 = makeFakeSdk();
  const fb2 = createFirebase({ config: real, importer: async (u) => (flaky ? Promise.reject(new Error("offline")) : fake2.importer(u)) });
  const off = createAuth({ fb: fb2 });
  eq([(await off.start()).status, off.describe().canRetry], ["offline", true], "no connection means offline mode");
  flaky = false;
  eq([(await off.retry()).status, off.getState().user.isAnonymous], ["ready", true], "retrying works once the connection is back");
  eq((await off.signInWithGoogle()).ok, true, "and so does signing in");

  // --- Signing out somewhere else ---
  const d = mk({});
  await d.auth.start();
  const before = d.auth.getState().user.uid;
  d.fake.setUser(null);
  await sleep(20);
  const afterOut = d.auth.getState();
  eq([afterOut.user !== null, afterOut.user && afterOut.user.isAnonymous, afterOut.user && afterOut.user.uid !== before], [true, true, true], "signed out elsewhere: the player becomes a guest again");
  d.auth.destroy();
  eq(d.auth.getState().status, "ready", "destroy stops listening without changing state");

  // --- Texts ---
  eq(describeAccount({ status: "offline", user: null, busy: false }).canRetry, true, "offline text");
  eq(describeAccount({ status: "ready", user: { isAnonymous: false, displayName: null, email: "a@b.c" }, busy: false }).title, "Signed in as a@b.c", "email when there is no name");
  eq(describeAccount({ status: "ready", user: { isAnonymous: true }, busy: true }).canUpgrade, false, "no upgrade while busy");
  eq(describeAccount({ status: "error", error: { message: "Bad", hint: "Fix it", retryable: false }, busy: false }).detail, "Bad Fix it", "error text");

  return true;
}

export default {
  describeAccount,
  createAuth,
  authSelfTest,
};
