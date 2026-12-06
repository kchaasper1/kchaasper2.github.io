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
// as before. Multiplayer (matchSync.js) will plug into the places marked
// ONLINE.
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
// ONLINE (later): matchSync.js will replace the local calls in submitTurn()
// and onBattleAction() (send the orders/actions, receive the others'), and
// menu.js will replace the small menu below.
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
import { createSaveManager, createBestBackend, recordGameResult, describeSave } from "./saveData.js";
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
export function createApp({ root, doc = typeof document !== "undefined" ? document : null, win = typeof window !== "undefined" ? window : null, seed, enableLoop = true, saves = null, profile: initialProfile = null, initialGame = null, startupMessage = null, auth = null }) {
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

  shell.append(menuBtn, menu, slotsPanel, report, toastBox, battleScreen, gameOver, askLayer);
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
    menu.style.display = menu.style.display === "none" ? "block" : "none";
    renderAccount();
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
      viewerOwnerId: HUMAN,
      ownerNames: NAMES,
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
      localOwnerId: HUMAN,
      ownerNames: NAMES,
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
    if (!game || !game.resolution) return false;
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
      pendingReport = { turn: game.lastTurn.turn, lines: summarizeTurn(game, game.lastTurn) };
    }
    // Show a new battle of the player's full screen once.
    const next = pendingBattlesOf(game, HUMAN).find((id) => !seen.has(id));
    if (next) {
      seen.add(next);
      showBattle(next);
    }
    if (viewing) updateBattleControls();
    else showEndMessages();
    scheduleSave();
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
    const outcome = game.winnerOwnerId === HUMAN ? "won" : game.winnerOwnerId === null ? "draw" : "lost";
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
    if (pendingBattlesOf(game, HUMAN).length > 0) return; // still fighting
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
      gameOverText.textContent = game.winnerOwnerId === HUMAN ? "Victory!" : game.winnerOwnerId === null ? "A draw" : "Defeat";
      gameOver.style.display = "flex";
    }
  }

  // ----- the player's battles on the full screen -----
  function recordOf(id) {
    return getBattle(game, id);
  }

  function syncFeeds() {
    const ids = new Set([...pendingBattlesOf(game, HUMAN), ...(viewing ? [viewing] : [])]);
    for (const id of ids) {
      const rec = recordOf(id);
      if (!rec) continue;
      const feed = feeds.get(id);
      if (feed) feed.sync(rec);
      else feeds.set(id, createBattleFeed({ seed: game.seed, record: rec, stepMs: BATTLE_STEP_MS, startAtLive: false }));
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
      localOwnerId: HUMAN,
      ownerNames: NAMES,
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
    const next = pendingBattlesOf(game, HUMAN).find((id) => id !== viewing);
    if (next) showBattle(next);
    else hideBattleScreen();
  }

  function renderTabs(pending) {
    tabs.textContent = "";
    if (pending.length < 2) return;
    for (const id of pending) {
      const rec = recordOf(id);
      const other = rec ? (rec.meta.attackerOwnerId === HUMAN ? rec.meta.defenderOwnerId : rec.meta.attackerOwnerId) : "?";
      const tab = button(`vs ${NAMES[other] || other}`, () => showBattle(id), id === viewing ? "background:#3b82f6;" : "");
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
    const myTurn = caught && !st.over && !rec.done && !!active && active.ownerId === HUMAN;
    battleUI.setInputEnabled(myTurn);
    const a = NAMES[rec.meta.attackerOwnerId] || rec.meta.attackerOwnerId;
    const d = NAMES[rec.meta.defenderOwnerId] || rec.meta.defenderOwnerId;
    battleTitle.textContent = `${a} vs ${d}`;
    battleStatus.textContent = st.over ? "Finished" : myTurn ? "Your move" : caught ? "Waiting…" : "Replaying…";
    renderTabs(pendingBattlesOf(game, HUMAN));
    autoBtn.disabled = !!st.over;
    if (caught && st.over) {
      const w = st.winnerOwnerId;
      bannerText.textContent = w === HUMAN ? "Victory in battle!" : w === null ? "The battle is a draw" : "You lost the battle";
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
      pendingHumanBattles: pendingBattlesOf(game, HUMAN),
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
    appRef = createApp({ root, saves, profile, initialGame, startupMessage, auth });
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
  startApp().then((app) => {
    window.app = app;
  });
}
