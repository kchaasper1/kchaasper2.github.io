// main.js
// The application: builds the screens, starts a game and runs the turn loop.
// This version is a game against the AI (World Battle vs AI) for one player.
// Games are saved in the browser (saveData.js): the game autosaves after every
// change and is resumed the next time the page opens, there are three manual
// slots in the menu, and the player's profile (unlocks, games won and lost) is
// kept. When firebaseConfig.js is filled in, saves and the profile are also
// mirrored to the cloud (firebase.js), and the menu gets an ACCOUNT section
// (auth.js): the player starts as a guest and can sign in with Google to keep
// their progress on any device. Without it, everything works offline exactly
// as before.
//
// ONLINE MATCHES (matchSync.js): with Firebase set up, the menu has "Play
// online…": create a match (2 to 4 players, optionally AI players for the empty
// places), share its 6-letter code, others join, the host starts it. An online
// match uses the same map and battle screens; orders and battle actions go
// through the match client, and everyone replays the same event list, so every
// player sees the same game. A bar at the top shows who the turn is waiting for
// and the countdown; if someone is away too long the AI plays for them until
// they return. The menu can resign, leave, and rejoin by code.
//
// ---------------------------------------------------------------
// WHAT HAPPENS
// ---------------------------------------------------------------
//  1. A new game: a map is generated from a seed (generateWorldBattle) and
//     turned into a game (createGame). The seed is kept in the address as
//     #seed=... so a map can be shared or replayed.
//  2. THE MAP SCREEN (overworldUI.js). You plan orders and press End turn.
//  3. The enemy AI plans its orders (overworldAI.js) and the turn resolves
//     (turnResolver.js).
//  4. Battles you are in open FULL SCREEN (battleUI.js) with the AI playing
//     the other side. Everything the AI does in your battle is replayed step
//     by step so you can follow it. Battles you are NOT in are resolved by
//     the AI at once and stay watchable as replays: click the crossed-swords
//     icon on the map (battleViewer.js popups, which can be minimized).
//     "Map" hides the battle screen without leaving the battle (the map's
//     panel offers "Fight!" to come back). "Auto-play" lets the AI play your
//     side of your battles.
//  5. When the turn is done, a short REPORT says what happened.
//  6. Eliminate the enemy to win. Lose your armies and villages and you lose.
//
// MENU (the ☰ button): account, new game, same map again, save and load, copy
// the map code, help.
//
// In online mode submitTurn() and onBattleAction() hand orders and actions to
// the match client instead of resolving them here.
//
// For tests and debugging, createApp() returns an object with the same
// functions the buttons use (see the end of createApp).

import { CONFIG } from "./config.js";
import { createSeed } from "./rng.js";
import { generateWorldBattle } from "./mapGenerator.js";
import { createGame, beginTurn, submitBattleAction, runAiBattles, getBattle } from "./turnResolver.js";
import { planOrders } from "./overworldAI.js";
import { MONSTER_OWNER } from "./monsters.js";
import { getActiveUnit } from "./battleGrid.js";
import { getUnitType } from "./unitTypes.js";
import { createOverworldUI } from "./overworldUI.js";
import { createBattleUI } from "./battleUI.js";
import { createBattleViewer, createBattleFeed, battleWorldPosition } from "./battleViewer.js";
import { createSaveManager, createBestBackend, recordGameResult, describeSave, setSetting } from "./saveData.js";
import { createMatchClient } from "./matchSync.js";
import { getFirebase, createCloudSaveManager, explainFirebaseError } from "./firebase.js";
import { createAuth, describeAccount } from "./auth.js";

export const HUMAN = "p1";
const ENEMY = CONFIG.MAP_GENERATION.ENEMY_OWNER_ID;
const AI_OWNERS = [ENEMY, MONSTER_OWNER];
export const NAMES = { [HUMAN]: "You", [ENEMY]: "Raiders", [MONSTER_OWNER]: "Monsters" };

const SAVE = CONFIG.SAVE;
const BAR_H = 44; // the top bar of the battle screen
const BATTLE_STEP_MS = 450; // how long each action of a battle is shown
const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

const HELP_LINES = [
  "Goal: eliminate the Raiders (they lose when they have no armies).",
  "Click your army to command it, then click the map to send it there.",
  "Click your village to hire troops. Villages pay gold every turn.",
  "Stand next to a village until the end of the turn to capture it.",
  "End turn sends your orders. Fights you are in open full screen.",
  "Click the crossed swords on the map to watch other battles.",
  "Drag to pan, wheel or pinch to zoom, Esc to deselect.",
  "Play online: create a match, share its code, the host starts it.",
];

// ---------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------

export function randomSeed() {
  return createSeed().toString(36);
}

// Reads #seed=... or ?seed=... from an address.
export function seedFromAddress(address) {
  const m = /[#?&]seed=([^&]+)/.exec(address || "");
  return m ? decodeURIComponent(m[1]) : null;
}

// One short sentence per thing that happened in a finished turn, from the
// turn's log (game.lastTurn): { turn, log, battles }.
export function summarizeTurn(game, record, names = NAMES, human = HUMAN) {
  const lines = [];
  const nm = (o) => names[o] || String(o);
  const village = (id) => (game.villages.find((v) => v.id === id) || {}).name || id;
  let income = 0;
  const frozen = new Set();
  let spawned = 0;

  for (const e of record.log) {
    switch (e.type) {
      case "battle_finished": {
        const b = record.battles[e.battleId];
        if (!b) break;
        const a = b.meta.attackerOwnerId;
        const d = b.meta.defenderOwnerId;
        if (a === human || d === human) {
          const other = nm(a === human ? d : a);
          lines.push(e.winnerOwnerId === human ? `Battle vs ${other}: you won` : e.winnerOwnerId === null ? `Battle vs ${other}: a draw` : `Battle vs ${other}: you lost`);
        } else {
          lines.push(`Battle ${nm(a)} vs ${nm(d)}: ${e.winnerOwnerId === null ? "a draw" : `${nm(e.winnerOwnerId)} won`}`);
        }
        break;
      }
      case "captured":
        lines.push(`${village(e.villageId)}: ${e.to === human ? "captured by you" : `captured by ${nm(e.to)}`}${e.from === human ? " (you lost it)" : ""}`);
        break;
      case "village_raid":
        lines.push(`Monsters raided ${village(e.villageId)}: income −${e.cutPercent}%`);
        break;
      case "village_income":
        if (e.ownerId === human) {
          income += e.collected;
          if (e.frozen) frozen.add(village(e.villageId));
        }
        break;
      case "hired":
        if (e.ownerId === human) lines.push(`Hired ${e.count} ${getUnitType(e.typeId).name}`);
        break;
      case "level_up":
        if (e.ownerId === human) lines.push(`${getUnitType(e.typeId).name} reached level ${e.to}`);
        break;
      case "upkeep":
        if (e.ownerId === human) {
          if (e.deserterCount > 0) lines.push(`${e.deserterCount} troops deserted (back pay owed: ${e.debt})`);
          else if (e.debt > 0) lines.push(`You owe ${e.debt} gold in back pay`);
        }
        break;
      case "monster_spawned":
        spawned++;
        break;
      case "monster_defeated":
        lines.push("A monster group was defeated");
        break;
      default:
        break;
    }
  }
  if (income > 0) lines.push(`+${income} gold from villages`);
  if (frozen.size > 0) lines.push(`Income frozen at ${[...frozen].join(", ")}`);
  if (spawned > 0) lines.push(spawned === 1 ? "A monster group appeared" : `${spawned} monster groups appeared`);
  return lines;
}

// Battles of one owner that are still being fought, by id.
export function pendingBattlesOf(game, ownerId) {
  return Object.values(game.battles)
    .filter((b) => !b.done && (b.meta.attackerOwnerId === ownerId || b.meta.defenderOwnerId === ownerId))
    .map((b) => b.id)
    .sort();
}

// ---------------------------------------------------------------
// The app
// ---------------------------------------------------------------

// root     the element to fill (the page's #app)
// doc, win the document and window (injectable for tests)
// seed         map seed (default: #seed=... in the address, else random)
// saves        a saveData.js manager (autosave, slots, profile), or null
// profile      the player's profile (its unlocks decide what can be hired)
// initialGame  a game to resume instead of starting a new one
// auth         an auth.js controller (guest / Google account), or null
// matchApi     { createClient({ name, unlocks }) } for online matches, or null
export function createApp({ root, doc = typeof document !== "undefined" ? document : null, win = typeof window !== "undefined" ? window : null, seed, enableLoop = true, saves = null, profile: initialProfile = null, initialGame = null, startupMessage = null, auth = null, matchApi = null }) {
  if (!doc) throw new Error("main: needs a document");

  // ----- small DOM helpers -----
  function h(tag, css, attrs = {}, textContent) {
    const e = doc.createElement(tag);
    if (css) e.style.cssText = css;
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (textContent !== undefined) e.textContent = textContent;
    return e;
  }
  const buttonCss = `min-height:32px;padding:0 12px;border:0;border-radius:6px;background:#2a3544;color:#e8edf3;font:13px ${FONT};cursor:pointer;`;
  const cardCss = `background:#181e26;border:1px solid #3a4756;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.5);color:#e8edf3;font:13px ${FONT};`;
  function button(label, onClick, css = "") {
    const b = h("button", buttonCss + css, { type: "button" }, label);
    b.addEventListener("click", onClick);
    return b;
  }

  // ----- the screens -----
  root.textContent = "";
  const shell = h("div", "position:absolute;left:0;top:0;width:100%;height:100%;overflow:hidden;background:#0f1418;");
  const mapCanvas = h("canvas", "position:absolute;left:0;top:0;z-index:0;");
  const viewerLayer = h("div", "position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:5;");
  shell.append(mapCanvas, viewerLayer);

  // Battle screen
  const battleScreen = h("div", "position:absolute;left:0;top:0;width:100%;height:100%;background:#0f1418;display:none;z-index:30;");
  const bar = h("div", `position:absolute;left:0;top:0;right:0;height:${BAR_H}px;display:flex;align-items:center;gap:8px;padding:0 10px;box-sizing:border-box;background:#181e26;border-bottom:1px solid #2e3946;font:13px ${FONT};color:#e8edf3;`);
  const battleTitle = h("span", "font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;");
  const battleStatus = h("span", "flex:1;color:#8b98a8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;");
  const tabs = h("span", "display:flex;gap:4px;");
  const autoBtn = button("Auto-play", () => autoPlayBattles(), "");
  autoBtn.title = "Let the AI play your side of your battles";
  const mapBtn = button("Map", () => hideBattleScreen(), "");
  mapBtn.title = "Back to the map (the battle waits for you)";
  bar.append(battleTitle, tabs, battleStatus, autoBtn, mapBtn);
  const battleCanvas = h("canvas", `position:absolute;left:0;top:${BAR_H}px;`);
  const banner = h("div", `${cardCss}position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);padding:18px 22px;text-align:center;display:none;z-index:2;`);
  const bannerText = h("div", "font-size:18px;font-weight:700;margin-bottom:12px;");
  banner.append(bannerText, button("Continue", () => continueAfterBattle(), "background:#3b82f6;"));
  battleScreen.append(bar, battleCanvas, banner);

  // Menu, report, messages, game over
  const menuBtn = button("☰", () => toggleMenu(), "position:absolute;left:8px;top:8px;z-index:20;width:36px;padding:0;font-size:18px;");
  menuBtn.setAttribute("aria-label", "Menu");
  const menu = h("div", `${cardCss}position:absolute;left:8px;top:48px;z-index:21;padding:10px;display:none;min-width:210px;`);
  const menuHelp = h("div", "display:none;margin-top:8px;color:#8b98a8;line-height:1.5;max-width:300px;");
  menuHelp.innerHTML = "";
  for (const line of HELP_LINES) menuHelp.appendChild(h("div", "margin-bottom:4px;", {}, `• ${line}`));
  const menuSeed = h("div", "margin-top:8px;color:#8b98a8;font-size:12px;");
  menu.append(
    button("New game", () => newGame(), "display:block;width:100%;margin-bottom:6px;"),
    button("Same map again", () => newGame(currentSeed), "display:block;width:100%;margin-bottom:6px;"),
    ...(saves
      ? [
          button("Save game…", () => openSlots("save"), "display:block;width:100%;margin-bottom:6px;"),
          button("Load game…", () => openSlots("load"), "display:block;width:100%;margin-bottom:6px;"),
        ]
      : []),
    button("Copy map code", () => copySeed(), "display:block;width:100%;margin-bottom:6px;"),
    button("How to play", () => (menuHelp.style.display = menuHelp.style.display === "none" ? "block" : "none"), "display:block;width:100%;"),
    menuHelp,
    menuSeed
  );

  const lobbyPanel = h("div", `${cardCss}position:absolute;left:8px;top:48px;z-index:24;padding:12px;display:none;width:min(380px,92%);box-sizing:border-box;max-height:calc(100% - 64px);overflow-y:auto;`);
  const onlineBar = h("div", `${cardCss}position:absolute;left:50%;top:8px;transform:translateX(-50%);z-index:18;padding:6px 12px;display:none;font-size:12px;max-width:70%;text-align:center;`);
  const onlineBox = h("div", "margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid #2e3946;display:none;");
  const inputCss = "width:100%;box-sizing:border-box;min-height:32px;padding:0 8px;border:1px solid #3a4756;border-radius:6px;background:#0f1418;color:#e8edf3;font:13px " + FONT + ";";
  const slotsPanel = h("div", `${cardCss}position:absolute;left:8px;top:48px;z-index:22;padding:12px;display:none;width:min(360px,92%);box-sizing:border-box;`);

  const report = h("div", `${cardCss}position:absolute;left:8px;top:48px;z-index:19;padding:10px 12px;max-width:min(320px,70%);display:none;`);
  const reportTitle = h("div", "font-weight:700;margin-bottom:6px;");
  const reportBody = h("div", "color:#c9d3de;line-height:1.5;");
  const reportClose = button("OK", () => (report.style.display = "none"), "margin-top:8px;min-height:28px;");
  report.append(reportTitle, reportBody, reportClose);

  const toastBox = h("div", `${cardCss}position:absolute;left:50%;top:10px;transform:translateX(-50%);z-index:25;padding:8px 14px;display:none;max-width:80%;`);

  const gameOver = h("div", "position:absolute;left:0;top:0;width:100%;height:100%;background:rgba(8,10,13,.72);display:none;align-items:center;justify-content:center;z-index:40;");
  const gameOverCard = h("div", `${cardCss}padding:22px 28px;text-align:center;`);
  const gameOverText = h("div", "font-size:24px;font-weight:700;margin-bottom:14px;");
  gameOverCard.append(
    gameOverText,
    button("New game", () => newGame(), "background:#3b82f6;margin-right:8px;"),
    button("Same map again", () => newGame(currentSeed)),
    button("Keep looking", () => (gameOver.style.display = "none"), "margin-left:8px;")
  );
  gameOver.appendChild(gameOverCard);

  // Account section at the top of the menu (only with auth)
  const accountBox = h("div", "margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid #2e3946;");
  const accountTitle = h("div", "font-weight:700;");
  const accountDetail = h("div", "color:#8b98a8;font-size:12px;margin:2px 0 8px;max-width:260px;line-height:1.4;");
  const accountButtons = h("div", "display:flex;flex-wrap:wrap;gap:6px;");
  accountBox.append(accountTitle, accountDetail, accountButtons);
  if (auth) menu.prepend(accountBox);

  // A small question dialog: ask("text", [["Label", value], ...]) -> Promise
  const askLayer = h("div", "position:absolute;left:0;top:0;width:100%;height:100%;background:rgba(8,10,13,.72);display:none;align-items:center;justify-content:center;z-index:50;padding:16px;box-sizing:border-box;");
  const askCard = h("div", `${cardCss}padding:18px 20px;max-width:380px;`);
  const askText = h("div", "line-height:1.5;margin-bottom:14px;");
  const askButtons = h("div", "display:flex;flex-direction:column;gap:6px;");
  askCard.append(askText, askButtons);
  askLayer.appendChild(askCard);

  if (matchApi) menu.prepend(onlineBox);
  const localMenuButtons = [...menu.querySelectorAll("button")].filter((b) => ["New game", "Same map again", "Save game…", "Load game…"].includes(b.textContent));
  shell.append(menuBtn, menu, slotsPanel, lobbyPanel, onlineBar, report, toastBox, battleScreen, gameOver, askLayer);
  root.appendChild(shell);

  // ----- state -----
  let game = null;
  let currentSeed = null;
  let overworld = null;
  let viewer = null;
  let battleUI = null;
  let viewing = null; // id of the battle on the full screen, or null
  const feeds = new Map(); // battle id -> feed for the player's battles
  const seen = new Set(); // player battles already shown full screen
  let reportedTurn = 0;
  let pendingReport = null;
  let overShown = false;
  let autoPlaying = false;
  let toastTimer = null;
  let profile = initialProfile;
  let myOwner = HUMAN; // the player on this screen (p1..p4 in an online match)
  let names = { ...NAMES }; // owner id -> name shown in the UI
  let online = null; // { client, started, unsub, timer } while in an online match
  let awaitingAction = false; // a battle action was sent and has not come back yet
  let resultRecorded = false;
  let saveTimer = null;
  let saveWarned = false;
  let cloudWarned = false;
  let frame = null;
  let lastTime = null;
  let destroyed = false;

  const size = () => ({
    w: Math.max(320, root.clientWidth || (win && win.innerWidth) || 960),
    h: Math.max(320, root.clientHeight || (win && win.innerHeight) || 600),
  });
  const dpr = () => (win && win.devicePixelRatio) || 1;

  // ----- messages -----
  function toast(text, ms = 4500) {
    toastBox.textContent = text;
    toastBox.style.display = "block";
    if (toastTimer && win) win.clearTimeout(toastTimer);
    if (win) toastTimer = win.setTimeout(() => (toastBox.style.display = "none"), ms);
  }

  function toggleMenu() {
    slotsPanel.style.display = "none";
    lobbyPanel.style.display = "none";
    menu.style.display = menu.style.display === "none" ? "block" : "none";
    renderAccount();
    renderMenuOnline();
  }

  function ask(text, choices) {
    return new Promise((resolve) => {
      askText.textContent = text;
      askButtons.textContent = "";
      for (const [label, value] of choices) {
        askButtons.appendChild(
          button(label, () => {
            askLayer.style.display = "none";
            resolve(value);
          })
        );
      }
      askLayer.style.display = "flex";
    });
  }

  // ----- the account section -----
  function renderAccount() {
    if (!auth) return;
    const d = describeAccount(auth.getState());
    accountTitle.textContent = d.title;
    accountDetail.textContent = d.detail;
    accountDetail.style.display = d.detail ? "block" : "none";
    accountButtons.textContent = "";
    if (d.canUpgrade) accountButtons.appendChild(button("Sign in with Google", () => onSignInClick(), "background:#3b82f6;"));
    if (d.canSignOut) accountButtons.appendChild(button("Sign out", () => onSignOutClick()));
    if (d.canRetry) accountButtons.appendChild(button("Try again", () => auth.retry()));
  }

  // The pop-up must open straight from the click, so auth.signInWithGoogle is
  // called right here, before anything is awaited.
  function onSignInClick() {
    auth
      .signInWithGoogle({
        confirmSwitch: (info) =>
          ask(
            `The Google account${info.email ? ` ${info.email}` : ""} is already used by a player. Sign in with it? Your progress on this device will be merged into it.`,
            [
              ["Sign in with that account", true],
              ["Cancel", false],
            ]
          ),
      })
      .then(handleAuthResult);
  }

  async function handleAuthResult(r) {
    if (!r.ok) {
      if (!r.cancelled) toast(`${r.message}${r.hint ? ` ${r.hint}` : ""}`, 9000);
      return;
    }
    await refreshProfile();
    if (r.kind === "linked") toast("Signed in. Your progress is now saved to your Google account.");
    else if (r.kind === "switched") toast("Signed in. Your progress on this device was merged into your account.");
    else if (r.kind === "signed_in") toast("Signed in.");
    if (r.sync && !r.sync.ok) toast(`Signed in, but your progress could not sync yet: ${r.sync.reason || r.sync.message}`, 8000);
  }

  async function onSignOutClick() {
    const choice = await ask("Sign out? You will go back to playing as a guest.", [
      ["Sign out", "keep"],
      ["Sign out and remove this device's saved data", "forget"],
      ["Cancel", null],
    ]);
    if (!choice) return;
    const r = await auth.signOut({ forgetLocal: choice === "forget" });
    if (!r.ok) {
      toast(`${r.message}${r.hint ? ` ${r.hint}` : ""}`, 8000);
      return;
    }
    await refreshProfile();
    toast(choice === "forget" ? "Signed out. This device's saved data was removed." : "Signed out.");
  }

  // Reads the profile again (after a sync or a sign-in changed it). New games
  // use its unlocks.
  async function refreshProfile() {
    if (!saves) return profile;
    profile = await saves.loadProfile();
    return profile;
  }

  // A problem with the cloud copy of a save. Being offline or signed out is
  // normal and stays silent; anything else (for example missing security
  // rules) is shown once.
  function reportCloudError(e) {
    const x = explainFirebaseError(e);
    const quiet = ["unauthenticated", "unavailable", "sdk_unavailable", "unconfigured", "auth/network-request-failed"];
    if (quiet.includes(x.code) || cloudWarned) return;
    cloudWarned = true;
    toast(`Cloud save problem: ${x.message}${x.hint ? ` ${x.hint}` : ""}`, 10000);
  }

  function copySeed() {
    const nav = win && win.navigator;
    if (nav && nav.clipboard && nav.clipboard.writeText) {
      nav.clipboard.writeText(currentSeed).then(() => toast(`Map code copied: ${currentSeed}`), () => toast(`Map code: ${currentSeed}`));
    } else toast(`Map code: ${currentSeed}`);
  }

  // ----- starting a game -----
  function newGame(useSeed) {
    const s = useSeed || randomSeed();
    const map = generateWorldBattle({ seed: s, mode: "ai", players: [{ ownerId: HUMAN }] });
    // What the player has unlocked on their profile can be hired in this game.
    loadGame(createGame({ map, unlocked: { [HUMAN]: profile ? profile.unlocks : [] } }), s);
  }

  // Replaces the current game (used by newGame; also handy for tests/saves).
  function loadGame(g, s = g.seed) {
    detachOnline(false);
    myOwner = HUMAN;
    names = { ...NAMES };
    hideBattleScreen();
    for (const f of feeds.keys()) feeds.delete(f);
    seen.clear();
    pendingReport = null;
    overShown = false;
    resultRecorded = false;
    autoPlaying = false;
    report.style.display = "none";
    gameOver.style.display = "none";
    menu.style.display = "none";
    slotsPanel.style.display = "none";
    game = g;
    currentSeed = String(s);
    reportedTurn = game.lastTurn ? game.lastTurn.turn : 0;
    menuSeed.textContent = `Map code: ${currentSeed}`;
    if (win && win.history && win.history.replaceState) {
      try {
        win.history.replaceState(null, "", `#seed=${encodeURIComponent(currentSeed)}`);
      } catch (e) {
        /* some environments do not allow changing the address */
      }
    }
    buildScreens();
    afterGameUpdate();
  }

  function buildScreens() {
    if (overworld) overworld.destroy();
    if (viewer) viewer.destroy();
    const { w, h: hgt } = size();
    viewer = createBattleViewer({
      container: viewerLayer,
      viewerOwnerId: myOwner,
      ownerNames: names,
      document: doc,
      width: w,
      height: hgt,
      getAnchor: (record, g) => {
        const p = battleWorldPosition(g, record);
        return p && overworld ? overworld.worldToScreen(p) : null;
      },
      onChange: () => overworld && overworld.render(),
    });
    overworld = createOverworldUI({
      canvas: mapCanvas,
      game,
      localOwnerId: myOwner,
      ownerNames: names,
      width: w,
      height: hgt,
      dpr: dpr(),
      getBattleMarkers: () => viewer.getMarkers(),
      onToggleBattle: (id) => viewer.toggle(id),
      onOpenBattle: (id) => showBattle(id),
      onSubmit: (orders) => submitTurn(orders),
    });
  }

  // ----- the turn -----
  // humanOrders: the player's orders from the map screen.
  // ONLINE: send the orders to matchSync instead; the other players' orders
  // (and the AI's) arrive from there.
  function submitTurn(humanOrders) {
    if (online) return submitOnline(humanOrders);
    if (!game || game.over || game.resolution) return false;
    try {
      const orders = { [HUMAN]: humanOrders, ...planOrders(game, [ENEMY]) };
      const res = beginTurn(game, orders);
      if (!res.ok) {
        toast(res.reason);
        overworld.setGame(game);
        return false;
      }
      const mine = res.rejected.filter((r) => r.ownerId === HUMAN);
      if (mine.length > 0) toast(`${mine.length} order${mine.length === 1 ? " was" : "s were"} not carried out: ${mine[0].reason}`);
      game = res.game;
      game = runAiBattles(game, AI_OWNERS).game;
      afterGameUpdate();
      return true;
    } catch (err) {
      console.error(err);
      toast(`Something went wrong: ${err.message}`, 8000);
      overworld.setGame(game);
      return false;
    }
  }

  // The player acted in a battle (a click on the battle screen).
  // ONLINE: send the action to matchSync; apply what it sends back.
  function onBattleAction(action) {
    if (online) return sendOnlineAction(action);
    const id = viewing;
    if (!id || !game) return null;
    const res = submitBattleAction(game, id, action, HUMAN);
    const feed = feeds.get(id);
    if (!res.ok) {
      toast(res.reason);
      if (battleUI && feed) battleUI.setState(feed.state);
      return null;
    }
    game = runAiBattles(res.game, AI_OWNERS).game;
    afterGameUpdate();
    if (battleUI && feed) battleUI.setState(feed.state); // unlocks the input until the replay catches up
    updateBattleControls();
    return res;
  }

  // Lets the AI play the player's side of the pending battles.
  function autoPlayBattles() {
    if (online || !game || !game.resolution) return false;
    autoPlaying = true;
    try {
      game = runAiBattles(game, [HUMAN, ...AI_OWNERS]).game;
    } finally {
      autoPlaying = false;
    }
    afterGameUpdate();
    return true;
  }

  // ----- after every change -----
  function afterGameUpdate() {
    overworld.setGame(game);
    viewer.sync(game);
    syncFeeds();
    if (!game.resolution && game.lastTurn && game.lastTurn.turn > reportedTurn) {
      reportedTurn = game.lastTurn.turn;
      pendingReport = { turn: game.lastTurn.turn, lines: summarizeTurn(game, game.lastTurn, names, myOwner) };
    }
    // Show a new battle of the player's full screen once.
    const next = pendingBattlesOf(game, myOwner).find((id) => !seen.has(id));
    if (next) {
      seen.add(next);
      showBattle(next);
    }
    if (viewing) updateBattleControls();
    else showEndMessages();
    if (online) {
      if (online.started && game.over) finishOnline();
    } else scheduleSave();
  }

  // ----- saving -----
  // The game saves itself shortly after every change. When it is over, the
  // result is counted on the profile and the autosave is removed, so the next
  // visit starts a fresh game.
  function scheduleSave() {
    if (!saves || !game || !win) return;
    if (game.over) {
      finishSaves();
      return;
    }
    if (saveTimer) win.clearTimeout(saveTimer);
    saveTimer = win.setTimeout(() => {
      saveTimer = null;
      flushSave();
    }, SAVE.AUTOSAVE_DELAY_MS);
  }

  async function flushSave() {
    if (online) return { ok: false, code: "online_match" };
    if (saveTimer && win) {
      win.clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (!saves || !game || game.over) return { ok: false, code: "nothing_to_save" };
    const res = await saves.saveGame(SAVE.AUTOSAVE_SLOT, game);
    if (!res.ok && !saveWarned) {
      saveWarned = true;
      toast(`Could not save your game: ${res.reason}`, 7000);
    }
    return res;
  }

  async function finishSaves() {
    if (resultRecorded) return;
    resultRecorded = true;
    if (saveTimer && win) {
      win.clearTimeout(saveTimer);
      saveTimer = null;
    }
    await saves.deleteGame(SAVE.AUTOSAVE_SLOT);
    const outcome = game.winnerOwnerId === myOwner ? "won" : game.winnerOwnerId === null ? "draw" : "lost";
    const res = await saves.updateProfile((p) => recordGameResult(p, outcome));
    if (res.ok) profile = res.profile;
  }

  // The "Save game…" and "Load game…" lists.
  async function openSlots(mode) {
    menu.style.display = "none";
    slotsPanel.textContent = "";
    slotsPanel.style.display = "block";
    slotsPanel.appendChild(h("div", "font-weight:700;margin-bottom:8px;", {}, mode === "save" ? "Save game" : "Load game"));
    const metas = await saves.listGames();
    const slots = mode === "save" ? SAVE.MANUAL_SLOTS : [SAVE.AUTOSAVE_SLOT, ...SAVE.MANUAL_SLOTS];
    for (const slot of slots) {
      const meta = metas.find((m) => m.slot === slot);
      const label = slot === SAVE.AUTOSAVE_SLOT ? "Autosave" : `Slot ${slot.replace(/\D+/g, "") || slot}`;
      const row = h("div", "display:flex;align-items:center;gap:6px;margin-bottom:6px;");
      const info = h("div", "flex:1;min-width:0;");
      info.append(h("div", "font-weight:600;", {}, label), h("div", "color:#8b98a8;font-size:12px;", {}, meta ? describeSave(meta) : "Empty"));
      row.appendChild(info);
      if (mode === "save") {
        row.appendChild(
          button(meta ? "Overwrite" : "Save", async () => {
            const res = await saves.saveGame(slot, game);
            slotsPanel.style.display = "none";
            toast(res.ok ? `Saved to ${label}` : `Could not save: ${res.reason}`);
          })
        );
      } else if (meta) {
        row.appendChild(
          button("Load", async () => {
            const res = await saves.loadGame(slot);
            if (!res.ok) {
              toast(res.reason, 7000);
              return;
            }
            loadGame(res.game);
            toast(`Loaded ${label}`);
          })
        );
        if (slot !== SAVE.AUTOSAVE_SLOT) {
          row.appendChild(
            button("✕", async () => {
              await saves.deleteGame(slot);
              openSlots(mode);
            }, "min-width:32px;padding:0 8px;")
          );
        }
      }
      slotsPanel.appendChild(row);
    }
    slotsPanel.appendChild(button("Close", () => (slotsPanel.style.display = "none"), "margin-top:4px;"));
  }

  function showEndMessages() {
    if (pendingBattlesOf(game, myOwner).length > 0) return; // still fighting
    if (pendingReport && pendingReport.lines.length > 0) {
      reportTitle.textContent = `Turn ${pendingReport.turn} report`;
      reportBody.textContent = "";
      const shown = pendingReport.lines.slice(0, 9);
      for (const l of shown) reportBody.appendChild(h("div", "", {}, `• ${l}`));
      if (pendingReport.lines.length > shown.length) reportBody.appendChild(h("div", "color:#8b98a8;", {}, `…and ${pendingReport.lines.length - shown.length} more`));
      report.style.display = "block";
    }
    pendingReport = null;
    if (game.over && !overShown) {
      overShown = true;
      gameOverText.textContent = game.winnerOwnerId === myOwner ? "Victory!" : game.winnerOwnerId === null ? "A draw" : "Defeat";
      gameOver.style.display = "flex";
    }
  }

  // ----- the player's battles on the full screen -----
  function recordOf(id) {
    return getBattle(game, id);
  }

  function syncFeeds() {
    const ids = new Set([...pendingBattlesOf(game, myOwner), ...(viewing ? [viewing] : [])]);
    for (const id of ids) {
      const rec = recordOf(id);
      if (!rec) continue;
      const feed = feeds.get(id);
      if (feed) {
        if (feed.sync(rec) > 0) awaitingAction = false; // our action (or someone's) came back
      } else feeds.set(id, createBattleFeed({ seed: game.seed, record: rec, stepMs: BATTLE_STEP_MS, startAtLive: false }));
    }
    for (const id of [...feeds.keys()]) if (!recordOf(id)) feeds.delete(id);
  }

  function showBattle(id) {
    const rec = recordOf(id);
    if (!rec) return;
    syncFeeds();
    const feed = feeds.get(id);
    if (!feed) return;
    viewing = id;
    if (battleUI) battleUI.destroy();
    const { w, h: hgt } = size();
    battleScreen.style.display = "block";
    battleUI = createBattleUI({
      canvas: battleCanvas,
      state: feed.state,
      localOwnerId: myOwner,
      ownerNames: names,
      onAction: (a) => onBattleAction(a),
      width: w,
      height: hgt - BAR_H,
      dpr: dpr(),
    });
    updateBattleControls();
  }

  function hideBattleScreen() {
    viewing = null;
    if (battleUI) {
      battleUI.destroy();
      battleUI = null;
    }
    battleScreen.style.display = "none";
    banner.style.display = "none";
    if (game) {
      overworld && overworld.render();
      showEndMessages();
    }
  }

  // The "Continue" button after a battle: next battle of the player, or the map.
  function continueAfterBattle() {
    banner.style.display = "none";
    const next = pendingBattlesOf(game, myOwner).find((id) => id !== viewing);
    if (next) showBattle(next);
    else hideBattleScreen();
  }

  function renderTabs(pending) {
    tabs.textContent = "";
    if (pending.length < 2) return;
    for (const id of pending) {
      const rec = recordOf(id);
      const other = rec ? (rec.meta.attackerOwnerId === myOwner ? rec.meta.defenderOwnerId : rec.meta.attackerOwnerId) : "?";
      const tab = button(`vs ${names[other] || other}`, () => showBattle(id), id === viewing ? "background:#3b82f6;" : "");
      tabs.appendChild(tab);
    }
  }

  // Input is only allowed when the replay has caught up and it is the
  // player's unit's turn.
  function updateBattleControls() {
    if (!viewing || !battleUI) return;
    const rec = recordOf(viewing);
    const feed = feeds.get(viewing);
    if (!rec || !feed) {
      hideBattleScreen();
      return;
    }
    const st = feed.state;
    const caught = feed.index >= feed.liveIndex;
    const active = getActiveUnit(st);
    const myTurn = caught && !st.over && !rec.done && !awaitingAction && !!active && active.ownerId === myOwner;
    battleUI.setInputEnabled(myTurn);
    const a = names[rec.meta.attackerOwnerId] || rec.meta.attackerOwnerId;
    const d = names[rec.meta.defenderOwnerId] || rec.meta.defenderOwnerId;
    battleTitle.textContent = `${a} vs ${d}`;
    battleStatus.textContent = st.over ? "Finished" : myTurn ? "Your move" : caught ? "Waiting…" : "Replaying…";
    renderTabs(pendingBattlesOf(game, myOwner));
    autoBtn.disabled = !!st.over;
    if (caught && st.over) {
      const w = st.winnerOwnerId;
      bannerText.textContent = w === myOwner ? "Victory in battle!" : w === null ? "The battle is a draw" : "You lost the battle";
      banner.style.display = "block";
    } else banner.style.display = "none";
  }

  // ----- animation loop -----
  function tick(dt) {
    let changed = false;
    for (const [id, feed] of feeds) {
      const steps = feed.tick(dt);
      if (steps.length === 0) continue;
      changed = true;
      if (id === viewing && battleUI) {
        battleUI.setState(feed.state);
        for (const s of steps) {
          const a = s.action;
          if (a && a.type === "attack" && s.report) battleUI.showAttack({ attackerId: a.unitId, targetId: a.targetId, report: s.report });
        }
      }
    }
    if (viewing) updateBattleControls();
    return changed;
  }

  function loop(now) {
    frame = null;
    if (destroyed) return;
    const dt = lastTime === null ? 16 : Math.min(100, now - lastTime);
    lastTime = now;
    tick(dt);
    if (win && win.requestAnimationFrame) frame = win.requestAnimationFrame(loop);
  }

  // ----- online matches -----
  const lobbyForm = { maxPlayers: 2, aiFill: false, layout: "ring" };

  function playerName() {
    const saved = profile && profile.settings && profile.settings.playerName;
    if (saved) return String(saved).slice(0, 20);
    const u = auth && auth.getState().user;
    return (u && u.displayName) || `Player ${u ? String(u.uid).slice(-4) : ""}`.trim();
  }

  function canPlayOnline() {
    if (!matchApi) return { ok: false, reason: "Online play is not set up." };
    const u = auth && auth.getState().user;
    if (!u) return { ok: false, reason: "Not connected yet. Please wait a moment and try again." };
    return { ok: true };
  }

  function newClient() {
    return matchApi.createClient({ name: playerName(), unlocks: profile ? profile.unlocks : [] });
  }

  // One write to the profile: remember (or forget) the match in progress, and
  // optionally count a finished game.
  async function updateOnlineProfile(code, outcome) {
    if (!saves) return;
    const res = await saves.updateProfile((p) => setSetting(outcome ? recordGameResult(p, outcome) : p, "lastMatch", code || ""));
    if (res.ok) profile = res.profile;
  }

  function openOnlinePanel() {
    const can = canPlayOnline();
    if (!can.ok) {
      toast(can.reason);
      return;
    }
    menu.style.display = "none";
    slotsPanel.style.display = "none";
    lobbyPanel.style.display = "block";
    renderLobby();
  }

  function choiceButton(label, selected, onClick) {
    return button(label, onClick, selected ? "background:#3b82f6;" : "");
  }

  function renderLobby() {
    lobbyPanel.textContent = "";
    const row = (css = "display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap;align-items:center;") => lobbyPanel.appendChild(h("div", css));
    lobbyPanel.appendChild(h("div", "font-weight:700;font-size:15px;margin-bottom:8px;", {}, "Play online"));

    if (!online) {
      const nameInput = h("input", inputCss, { type: "text", maxlength: "20", placeholder: "Your name", "aria-label": "Your name" });
      nameInput.value = playerName();
      nameInput.addEventListener("change", () => {
        const value = nameInput.value.trim().slice(0, 20);
        if (saves) saves.updateProfile((p) => setSetting(p, "playerName", value)).then((r) => r.ok && (profile = r.profile));
      });
      lobbyPanel.append(h("div", "color:#8b98a8;font-size:12px;margin-bottom:4px;", {}, "Your name"), nameInput);

      lobbyPanel.appendChild(h("div", "font-weight:600;margin:12px 0 6px;", {}, "Create a match"));
      const sizes = row();
      for (const n of [2, 3, 4]) sizes.appendChild(choiceButton(`${n} players`, lobbyForm.maxPlayers === n, () => ((lobbyForm.maxPlayers = n), renderLobby())));
      const opts = row();
      opts.appendChild(choiceButton(`AI fills empty places: ${lobbyForm.aiFill ? "on" : "off"}`, lobbyForm.aiFill, () => ((lobbyForm.aiFill = !lobbyForm.aiFill), renderLobby())));
      opts.appendChild(choiceButton(lobbyForm.layout === "ring" ? "Fair start" : "Random start", false, () => ((lobbyForm.layout = lobbyForm.layout === "ring" ? "irregular" : "ring"), renderLobby())));
      lobbyPanel.appendChild(button("Create match", () => createOnline(), "background:#3b82f6;width:100%;"));

      lobbyPanel.appendChild(h("div", "font-weight:600;margin:14px 0 6px;", {}, "Join with a code"));
      const joinRow = row();
      const codeInput = h("input", inputCss + "flex:1;width:auto;text-transform:uppercase;", { type: "text", maxlength: "6", placeholder: "ABC123", "aria-label": "Match code" });
      joinRow.append(codeInput, button("Join", () => joinOnline(codeInput.value)));
      const last = profile && profile.settings && profile.settings.lastMatch;
      if (last) lobbyPanel.appendChild(button(`Rejoin match ${last}`, () => rejoinOnline(last), "width:100%;margin-top:4px;"));
      lobbyPanel.appendChild(button("Close", () => (lobbyPanel.style.display = "none"), "margin-top:10px;"));
      return;
    }

    const v = online.client.getView();
    if (v.phase === "starting") {
      lobbyPanel.appendChild(h("div", "", {}, "Starting the match…"));
      return;
    }
    if (!v.lobby) {
      lobbyPanel.appendChild(h("div", "", {}, "Connecting…"));
      return;
    }
    lobbyPanel.appendChild(h("div", "color:#8b98a8;font-size:12px;", {}, "Match code (share it with your friends)"));
    const codeRow = row();
    codeRow.appendChild(h("div", "font-size:26px;font-weight:700;letter-spacing:4px;", { "data-match-code": v.code }, v.code));
    codeRow.appendChild(button("Copy", () => copyText(v.code)));
    lobbyPanel.appendChild(h("div", "font-weight:600;margin:8px 0 4px;", {}, `Players (${v.lobby.players.length}/${v.lobby.settings.maxPlayers})`));
    for (const p of v.lobby.players) {
      lobbyPanel.appendChild(h("div", "margin-bottom:2px;", {}, `${p.name}${p.isMe ? " (you)" : ""}${p.uid === v.lobby.hostUid ? " · host" : ""}`));
    }
    if (v.lobby.settings.aiFill) lobbyPanel.appendChild(h("div", "color:#8b98a8;font-size:12px;", {}, "AI players will fill the empty places."));
    const buttonsRow = row("display:flex;gap:6px;margin-top:10px;");
    if (v.lobby.isHost) {
      const enough = v.lobby.players.length >= 2 || v.lobby.settings.aiFill;
      const startBtn = button(enough ? "Start match" : "Waiting for players…", () => startOnline(), "background:#3b82f6;");
      startBtn.disabled = !enough;
      buttonsRow.appendChild(startBtn);
    } else {
      buttonsRow.appendChild(h("div", "color:#8b98a8;align-self:center;", {}, "Waiting for the host to start…"));
    }
    buttonsRow.appendChild(button("Leave", () => leaveLobby()));
    buttonsRow.appendChild(button("Hide", () => (lobbyPanel.style.display = "none")));
  }

  function copyText(text) {
    const nav = win && win.navigator;
    if (nav && nav.clipboard && nav.clipboard.writeText) nav.clipboard.writeText(text).then(() => toast(`Copied ${text}`), () => toast(text));
    else toast(text);
  }

  function failText(res) {
    return `${res.reason || res.message || "Something went wrong."}${res.hint ? ` ${res.hint}` : ""}`;
  }

  async function createOnline() {
    const client = newClient();
    const res = await client.create({ maxPlayers: lobbyForm.maxPlayers, aiFill: lobbyForm.aiFill, layout: lobbyForm.layout });
    if (!res.ok) return toast(failText(res), 8000);
    attachOnline(client);
  }

  async function joinOnline(rawCode) {
    const code = String(rawCode || "").trim();
    if (code.length < 4) return toast("Type the match code first.");
    const client = newClient();
    const res = await client.join(code);
    if (!res.ok) return toast(failText(res), 8000);
    attachOnline(client);
  }

  async function rejoinOnline(code) {
    const client = newClient();
    await client.open(code);
    for (let i = 0; i < 40 && client.getView().phase === "closed"; i++) await new Promise((r) => (win ? win.setTimeout(r, 50) : setTimeout(r, 50)));
    const v = client.getView();
    if (v.phase === "closed" || v.phase === "cancelled" || !v.myOwnerId) {
      client.close();
      toast("That match was not found, or you are not in it.");
      if (v.phase === "closed" || v.phase === "cancelled") updateOnlineProfile("", null);
      return;
    }
    attachOnline(client);
  }

  async function startOnline() {
    const res = await online.client.start();
    if (!res.ok) toast(failText(res), 8000);
  }

  async function leaveLobby() {
    const res = await online.client.leave();
    if (!res.ok && res.code !== "started") toast(failText(res));
    detachOnline(true);
  }

  function attachOnline(client) {
    online = { client, started: false, unsub: null, timer: null };
    online.unsub = client.subscribe(onOnlineView);
    if (win && win.setInterval) online.timer = win.setInterval(() => tickOnline(), 1000);
    updateOnlineProfile(client.getView().code, null);
    lobbyPanel.style.display = "block";
    applyMode();
    onOnlineView(client.getView());
  }

  // Stops following the match (the match itself goes on without you).
  function detachOnline(forget) {
    if (!online) return;
    if (online.timer && win) win.clearInterval(online.timer);
    if (online.unsub) online.unsub();
    online.client.close();
    online = null;
    onlineBar.style.display = "none";
    lobbyPanel.style.display = "none";
    awaitingAction = false;
    if (forget) updateOnlineProfile("", null);
    applyMode();
  }

  function namesFor(view) {
    const out = { [MONSTER_OWNER]: "Monsters" };
    for (const p of view.players) out[p.ownerId] = p.ownerId === view.myOwnerId ? "You" : p.name;
    return out;
  }

  // Every change of the match (lobby or game) arrives here.
  function onOnlineView(view) {
    if (!online) return;
    if (view.phase === "cancelled") {
      toast("The host cancelled the match.");
      detachOnline(true);
      return;
    }
    if (view.phase === "lobby" || view.phase === "starting" || view.phase === "closed") {
      if (lobbyPanel.style.display !== "none") renderLobby();
      return;
    }
    if (!view.myOwnerId) {
      toast("Watching a match is not available yet.");
      detachOnline(false);
      return;
    }
    if (!online.started) startOnlineGame(view);
    else {
      game = view.game;
      afterGameUpdate();
    }
    updateOnlineBar(view);
  }

  function startOnlineGame(view) {
    hideBattleScreen();
    feeds.clear();
    seen.clear();
    pendingReport = null;
    overShown = false;
    resultRecorded = false;
    awaitingAction = false;
    for (const el of [report, gameOver, menu, slotsPanel, lobbyPanel]) el.style.display = "none";
    myOwner = view.myOwnerId;
    names = namesFor(view);
    game = view.game;
    currentSeed = String(game.seed);
    menuSeed.textContent = `Match code: ${view.code}`;
    reportedTurn = game.lastTurn ? game.lastTurn.turn : 0;
    online.started = true;
    buildScreens();
    applyMode();
    afterGameUpdate();
  }

  function submitOnline(orders) {
    online.client.submitOrders(orders).then((res) => {
      if (!res.ok) {
        toast(failText(res));
        if (overworld) overworld.resetSubmitted();
      }
    });
    return true;
  }

  // One action from the battle screen, sent to the match.
  function sendOnlineAction(action) {
    const id = viewing;
    if (!id) return null;
    awaitingAction = true;
    updateBattleControls();
    online.client.battleAction(id, action).then((res) => {
      if (res.ok) return;
      awaitingAction = false;
      toast(failText(res));
      const feed = feeds.get(id);
      if (battleUI && feed) battleUI.setState(feed.state);
      updateBattleControls();
    });
    return { ok: true };
  }

  async function finishOnline() {
    if (resultRecorded) return;
    resultRecorded = true;
    const outcome = game.winnerOwnerId === myOwner ? "won" : game.winnerOwnerId === null ? "draw" : "lost";
    await updateOnlineProfile("", outcome);
  }

  // What the bar at the top says about the match.
  function onlineBarText(view) {
    if (view.phase === "over") return "The match is over.";
    const nm = (o) => names[o] || o;
    const parts = [];
    if (view.desync) parts.push(`⚠ Out of sync at turn ${view.desync.turn}: leave and rejoin the match`);
    if (view.myState === "ai") return "You were away: the AI is playing for you. Taking control back…";
    const g = view.game;
    if (g.resolution) parts.push("Battles in progress");
    else {
      const secs = Math.max(0, Math.ceil((view.planningEndsAt - view.serverNow) / 1000));
      if (view.myState === "planning") parts.push(`Turn ${g.turn}: send your orders (${secs} s left)`);
      else if (view.waitingFor.length > 0) parts.push(`Turn ${g.turn}: waiting for ${view.waitingFor.map(nm).join(", ")} (${secs} s)`);
      else parts.push(`Turn ${g.turn}: playing the turn…`);
    }
    const away = view.takenOver.filter((o) => o !== view.myOwnerId && !view.resigned.includes(o));
    if (away.length > 0) parts.push(`The AI is playing for ${away.map(nm).join(", ")}`);
    return parts.join(" · ");
  }

  function updateOnlineBar(view) {
    if (!online || !online.started) {
      onlineBar.style.display = "none";
      return;
    }
    const v = view || online.client.getView();
    if (!v.game) return;
    onlineBar.textContent = onlineBarText(v);
    onlineBar.style.display = "block";
  }

  // Once a second: ask for a takeover when someone ran out of time, and
  // refresh the countdown.
  function tickOnline() {
    if (!online) return;
    if (online.started) online.client.tick();
    updateOnlineBar();
  }

  // The online items of the menu.
  function renderMenuOnline() {
    if (!matchApi) return;
    onlineBox.style.display = "block";
    onlineBox.textContent = "";
    const blockCss = "display:block;width:100%;margin-bottom:6px;";
    if (!online) {
      onlineBox.appendChild(button("Play online…", () => openOnlinePanel(), blockCss));
      const last = profile && profile.settings && profile.settings.lastMatch;
      if (last) onlineBox.appendChild(button(`Rejoin match ${last}`, () => rejoinOnline(last), blockCss));
    } else if (!online.started) {
      onlineBox.appendChild(button("Open the lobby", () => openOnlinePanel(), blockCss));
    } else {
      if (!game.over) {
        onlineBox.appendChild(
          button("Resign", async () => {
            menu.style.display = "none";
            const yes = await ask("Resign? You will lose the match.", [["Resign", true], ["Cancel", false]]);
            if (!yes) return;
            const r = await online.client.resign();
            if (!r.ok) toast(failText(r));
          }, blockCss)
        );
      }
      onlineBox.appendChild(
        button("Leave match", async () => {
          menu.style.display = "none";
          const yes = await ask("Leave this match? It goes on without you (the AI plays for you after a while). You can rejoin with its code.", [["Leave", true], ["Cancel", false]]);
          if (!yes) return;
          detachOnline(false);
          newGame();
        }, blockCss)
      );
    }
  }

  // The local-game items are hidden during an online match.
  function applyMode() {
    const playing = !!(online && online.started);
    for (const b of localMenuButtons) b.style.display = playing ? "none" : "block";
    autoBtn.style.display = playing ? "none" : "";
    renderMenuOnline();
  }

  // ----- sizes -----
  function layout() {
    if (!overworld) return;
    const { w, h: hgt } = size();
    overworld.resize(w, hgt, dpr());
    viewer.resize(w, hgt);
    if (battleUI) battleUI.resize(w, hgt - BAR_H, dpr());
  }
  const onResize = () => layout();
  if (win && win.addEventListener) win.addEventListener("resize", onResize);
  // A page that is closing or hidden saves what it has right away.
  const onLeave = () => {
    if (saves && game && !game.over) flushSave();
  };
  if (win && win.addEventListener) win.addEventListener("pagehide", onLeave);
  const onVisibility = () => {
    if (doc.visibilityState === "hidden") onLeave();
  };
  if (doc.addEventListener) doc.addEventListener("visibilitychange", onVisibility);

  // ----- go -----
  if (saves && !saves.persistent) {
    toast("Your browser blocks saving. Your progress will be lost when you close the page.", 9000);
  }
  if (initialGame) {
    loadGame(initialGame);
    toast(`Resumed your game (turn ${initialGame.turn})`);
  } else {
    newGame(seed || (win && win.location ? seedFromAddress(win.location.hash + win.location.search) : null) || undefined);
  }
  if (startupMessage) toast(startupMessage, 7000);
  if (auth) {
    auth.subscribe(() => renderAccount());
    renderAccount();
    // Connect in the background; the game is already playable.
    auth.start().then(async () => {
      await refreshProfile();
      renderAccount();
    });
  }
  if (enableLoop && win && win.requestAnimationFrame) frame = win.requestAnimationFrame(loop);

  return {
    getGame: () => game,
    getSeed: () => currentSeed,
    getProfile: () => profile,
    getAuth: () => auth,
    // Online matches (used by the menu; exposed for tests and debugging).
    getOnlineView: () => (online ? online.client.getView() : null),
    openOnlinePanel,
    tickOnline,
    detachOnline,
    refreshProfile,
    reportCloudError,
    // Saves right now (the autosave normally waits a moment). Returns a promise.
    flushSave,
    newGame,
    loadGame,
    submitTurn,
    autoPlayBattles,
    showBattle,
    hideBattleScreen,
    // The same function the battle screen's clicks use.
    battleAction: onBattleAction,
    tick,
    layout,
    getOverworld: () => overworld,
    getViewer: () => viewer,
    getBattleUI: () => battleUI,
    getState: () => ({
      viewing,
      battleScreenVisible: battleScreen.style.display !== "none",
      reportVisible: report.style.display !== "none",
      gameOverVisible: gameOver.style.display !== "none",
      pendingHumanBattles: pendingBattlesOf(game, myOwner),
    }),
    destroy() {
      destroyed = true;
      if (win && win.removeEventListener) {
        win.removeEventListener("resize", onResize);
        win.removeEventListener("pagehide", onLeave);
      }
      if (doc.removeEventListener) doc.removeEventListener("visibilitychange", onVisibility);
      if (saveTimer && win) win.clearTimeout(saveTimer);
      if (auth) auth.destroy();
      detachOnline(false);
      if (frame !== null && win && win.cancelAnimationFrame) win.cancelAnimationFrame(frame);
      if (overworld) overworld.destroy();
      if (viewer) viewer.destroy();
      if (battleUI) battleUI.destroy();
      root.textContent = "";
    },
  };
}

// ---------------------------------------------------------------
// Self test (the pure helpers; the screens are tested in a simulated browser)
//   mainSelfTest()
// ---------------------------------------------------------------

export function mainSelfTest() {
  const eq = (actual, expected, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`mainSelfTest "${label}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  };
  eq(seedFromAddress("#seed=abc123"), "abc123", "seed from the hash");
  eq(seedFromAddress("?x=1&seed=a%20b"), "a b", "seed from the query");
  eq(seedFromAddress(""), null, "no seed");
  eq(typeof randomSeed(), "string", "random seeds are strings");

  const game = { villages: [{ id: "v1", name: "Oakfield" }, { id: "v2", name: "Ashford" }] };
  const record = {
    turn: 3,
    battles: { b1: { meta: { attackerOwnerId: "p1", defenderOwnerId: "ai" } }, b2: { meta: { attackerOwnerId: "ai", defenderOwnerId: "monsters" } } },
    log: [
      { type: "battle_finished", battleId: "b1", winnerOwnerId: "p1" },
      { type: "battle_finished", battleId: "b2", winnerOwnerId: "monsters" },
      { type: "captured", villageId: "v1", from: null, to: "p1" },
      { type: "captured", villageId: "v2", from: "p1", to: "ai" },
      { type: "village_raid", villageId: "v1", cutPercent: 30 },
      { type: "village_income", villageId: "v1", ownerId: "p1", collected: 7, frozen: false },
      { type: "village_income", villageId: "v2", ownerId: "p1", collected: 0, frozen: true },
      { type: "hired", ownerId: "p1", count: 2, typeId: "swordsman" },
      { type: "level_up", ownerId: "p1", typeId: "swordsman", from: 1, to: 2 },
      { type: "upkeep", ownerId: "p1", deserterCount: 3, debt: 12 },
      { type: "monster_spawned" },
      { type: "monster_defeated" },
    ],
  };
  const lines = summarizeTurn(game, record);
  eq(lines.includes("Battle vs Raiders: you won"), true, "your battle");
  eq(lines.includes("Battle Raiders vs Monsters: Monsters won"), true, "a battle you did not fight");
  eq(lines.includes("Oakfield: captured by you"), true, "your capture");
  eq(lines.includes("Ashford: captured by Raiders (you lost it)"), true, "a village lost");
  eq(lines.includes("Monsters raided Oakfield: income −30%"), true, "a raid");
  eq(lines.includes("+7 gold from villages"), true, "income");
  eq(lines.includes("Income frozen at Ashford"), true, "frozen income");
  eq(lines.includes("Hired 2 Swordsman"), true, "hired");
  eq(lines.includes("Swordsman reached level 2"), true, "level up");
  eq(lines.includes("3 troops deserted (back pay owed: 12)"), true, "desertion");
  eq(lines.includes("A monster group appeared"), true, "spawn");
  eq(lines.includes("A monster group was defeated"), true, "monster defeated");
  eq(summarizeTurn(game, { turn: 1, battles: {}, log: [] }), [], "a quiet turn has nothing to report");
  eq(pendingBattlesOf({ battles: { a: { id: "a", done: false, meta: { attackerOwnerId: "p1", defenderOwnerId: "ai" } }, b: { id: "b", done: true, meta: { attackerOwnerId: "p1", defenderOwnerId: "ai" } }, c: { id: "c", done: false, meta: { attackerOwnerId: "ai", defenderOwnerId: "monsters" } } } }, "p1"), ["a"], "only your unfinished battles");
  return true;
}

// ---------------------------------------------------------------
// Starting in the browser
// ---------------------------------------------------------------

export async function startApp() {
  const root = document.getElementById("app");
  if (!root) return null;
  try {
    // Saved progress lives in the browser first. If firebaseConfig.js is
    // filled in, saves and the profile are also mirrored to the cloud.
    const localBackend = createBestBackend(window);
    const localSaves = createSaveManager({ backend: localBackend });
    const fb = getFirebase();
    let appRef = null;
    let saves = localSaves;
    if (fb.isConfigured) {
      saves = createCloudSaveManager({ fb, localBackend, onCloudError: (e) => appRef && appRef.reportCloudError(e) }).saves;
    }
    const auth = createAuth({ fb, localSaves });
    // Online matches need the cloud. The committed-but-not-revealed orders of
    // a match are kept in this browser, so a reload does not lose them.
    let matchApi = null;
    if (fb.isConfigured) {
      const pendingStore = {
        get: (k) => localBackend.get(`${SAVE.APP_ID}:${k}`),
        set: (k, v) => localBackend.set(`${SAVE.APP_ID}:${k}`, v),
        remove: (k) => localBackend.remove(`${SAVE.APP_ID}:${k}`),
      };
      matchApi = { createClient: ({ name, unlocks }) => createMatchClient({ fb, uid: auth.getState().user.uid, name, unlocks, pendingStore }) };
    }

    // The game itself resumes from this device's copy right away; the cloud
    // connects afterwards, in the background.
    const profile = await localSaves.loadProfile();
    const wantsSeed = seedFromAddress(window.location.hash + window.location.search);
    let initialGame = null;
    let startupMessage = null;
    if (!wantsSeed) {
      const last = await localSaves.loadGame(SAVE.AUTOSAVE_SLOT);
      if (last.ok && !last.game.over) initialGame = last.game;
      else if (!last.ok && last.code !== "not_found") startupMessage = `Your last game could not be loaded (${last.reason}). Starting a new one.`;
    }
    appRef = createApp({ root, saves, profile, initialGame, startupMessage, auth, matchApi });
    return appRef;
  } catch (err) {
    console.error(err);
    root.textContent = "";
    const msg = document.createElement("p");
    msg.style.cssText = "padding:24px;color:#ff7b7b;font:14px system-ui,sans-serif;";
    msg.textContent = `The game could not start: ${err.message}`;
    root.appendChild(msg);
    return null;
  }
}

if (typeof document !== "undefined" && typeof window !== "undefined" && document.getElementById("app") && !window.__NO_AUTOSTART__) {
  // (Not window.app: a page element with id="app" already owns that name.)
  startApp().then((app) => {
    window.worldBattle = app;
  });
}
