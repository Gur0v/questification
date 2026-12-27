// @description Finishes Discord quests and tracks the rest, with a quest board, Orb totals and time estimates.
// @version 1.0.0
// @author Gurov
// @permissions discord http
// @enabled false

// Modified December 2026 from sunbird-questify-completer by pyoid and Toxin.Zero,
// a port of Equicord's Questify by Etorix. GPL-3.0-or-later.
//
// Permissions:
//   discord  Reads quests and submits progress through your Discord session.
//   http     Activity achievements only. Requests go to
//            https://<numeric app id>.discordsays.com and nowhere else.
//
// RISK: Discord may warn or ban accounts that complete quests with plugins.
// Until you turn on "I understand the risk", the plugin only reads quests.

"use strict";

const VERSION = "1.0.0";
const TAG = "[questification]";
const ICON = "res://ic_mana_quests_missions";
const MOBILE = phoenix.platform === "android" || phoenix.platform === "ios";
const LOCATION = MOBILE ? 12 : 11;
const QUEST_LIST = "/quests/@me";
const MAX_RATE_LIMIT_WAIT = 600;
const RETRY_FAILED_AFTER = 60 * 60 * 1000;
const STALL_MS = 3 * 60 * 1000;
const RETRY = { attempts: 4, retry: true };
const TINT_RUNNING = 0xff23a55a;
const TINT_CLAIM = 0xfff0b232;
const CLAIM_IN_DISCORD = "Claim on Discord's Quests page";
// Listed in the order tasks are preferred.
const KINDS = {
  WATCH_VIDEO: "video",
  WATCH_VIDEO_ON_MOBILE: "video",
  PLAY_ACTIVITY: "activity",
  ACHIEVEMENT_IN_ACTIVITY: "activity",
  PLAY_ON_DESKTOP: "play",
  PLAY_ON_XBOX: "play",
  PLAY_ON_PLAYSTATION: "play",
  STREAM_ON_DESKTOP: "stream",
};
const TASK_ORDER = [...(MOBILE ? ["WATCH_VIDEO_ON_MOBILE"] : []), ...Object.keys(KINDS)];
const KIND_LABEL = { video: "Video", play: "Game", activity: "Activity" };
const TYPE_SETTING = { video: "Video", play: "Games", activity: "Activities" };

const { log, ui } = phoenix;

// Settings

const S = phoenix.settings.define({
  risk: {
    type: "notice",
    variant: "danger",
    title: "Account risk",
    description: "Discord may warn or ban accounts that complete quests with plugins. While locked, this plugin only reads your quests.",
  },
  unlocked: {
    type: "switch",
    title: "I understand the risk",
    description: "Lets the plugin complete quests. Turning it off stops everything.",
    default: false,
    onChange(value) {
      if (value) {
        resume();
        reingest();
      } else {
        stopAll("automation locked");
      }
    },
  },
  autoComplete: {
    type: "switch",
    title: "Auto-complete quests",
    description: "Queue quests as they appear. When off, start them from the board.",
    default: true,
    onChange: reingest,
  },
  autoEnroll: {
    type: "switch",
    title: "Auto-accept quests",
    description: "Also accept quests you haven't accepted yourself.",
    default: false,
    onChange: reingest,
  },
  types: {
    type: "multiselect",
    title: "Quest types",
    description: "Video is the most reliable. Games usually only count on Discord for Windows with the game running. Activity achievements authorize the activity's app, then remove it again.",
    options: [
      { value: "video", label: "Video" },
      { value: "play", label: "Games (desktop and console)" },
      { value: "activity", label: "Activities" },
    ],
    default: ["video"],
    onChange: reingest,
  },
  rewards: {
    type: "multiselect",
    title: "Rewards",
    description: "Only queue quests with these rewards. Select none to allow all.",
    options: [
      { value: "4", label: "Orbs" },
      { value: "3", label: "Collectibles" },
      { value: "2", label: "In-game items" },
      { value: "1", label: "Codes" },
      { value: "5", label: "Nitro trials" },
    ],
    default: ["4", "3", "2", "1", "5"],
    onChange: reingest,
  },
  questSort: {
    type: "select",
    title: "Quest order",
    description: "Ties in Orb value go to the quest that expires first.",
    options: [
      { value: "time", label: "Expiry" },
      { value: "orbs", label: "Orb value" },
    ],
    default: "time",
    onChange: repaint,
  },
  videoPace: {
    type: "select",
    title: "Video pace",
    description: "Catch up is faster on quests you accepted a while ago.",
    options: [
      { value: "real", label: "Real time" },
      { value: "catchup", label: "Catch up" },
    ],
    default: "real",
  },
  claim: {
    type: "switch",
    title: "Claim rewards automatically",
    description: "If Discord asks for a captcha, you claim that one yourself.",
    default: false,
    onChange: reingest,
  },
  showClaimed: {
    type: "switch",
    title: "Show claimed quests",
    default: false,
    onChange: redraw,
  },
  scanEvery: {
    type: "number",
    title: "Minutes between quest checks",
    description: "5 to 360, or 0 to turn it off. Opening Discord's Quests page always checks.",
    default: 30,
    onChange: restartBackground,
  },
  headerButton: {
    type: "switch",
    title: "Quests button in the chat header",
    description: "Green while a quest runs, gold when there's something to claim.",
    default: true,
    onChange: mountHeaderButton,
  },
  nowPlaying: {
    type: "switch",
    title: "Now-playing panel (desktop)",
    description: "Shows the running quest above your account.",
    default: true,
    onChange: paintNowPlaying,
  },
  notifications: {
    type: "switch",
    title: "Notifications",
    description: "When quests appear, finish, fail or need you.",
    default: true,
  },
  board: {
    type: "button",
    title: "Open quest board",
    onPress: openBoard,
  },
});

// State. Bumping `generation` (account switch, unload) ends every operation in flight.

let generation = 0;
let userId = null;
let isNitro = false;
let unloaded = false;
let lastUpdated = 0;
let blockedUntil = 0;
let halted = null;
let ownListRequests = 0;

const entries = new Map();
const latest = new Map();
const claimJobs = new Set();
let activeRun = null;
let activeScan = null;
let activeClaimBatch = null;

let headerHandle = null;
let panelHandle = null;
let pageHandle = null;
let backgroundGeneration = 0;
let lastPaint = 0;

// Reading quests

const rand = (min, max) => min + Math.random() * (max - min);
const userStatus = quest => quest?.user_status ?? {};
const taskMap = quest => quest.config?.task_config_v2?.tasks ?? {};
const rewardList = quest => quest.config?.rewards_config?.rewards ?? [];
const expiryMs = quest => Date.parse(quest.config?.expires_at) || Infinity;
const progressOf = (status, task) => status.progress?.[task]?.value ?? 0;
const isActive = entry => entry.state === "running" || entry.state === "queued";

// Quest names end up in chat replies, so they must not ping anyone.
function safeText(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim()
    .slice(0, 180)
    .replace(/@/g, "@\u200b");
}

function questName(quest) {
  return safeText(quest.config?.messages?.quest_name) || quest.id;
}

function questStage(quest) {
  const status = userStatus(quest);
  if (status.claimed_at) return "claimed";
  if (status.completed_at) return "ready";
  if (expiryMs(quest) < Date.now()) return "expired";
  return status.enrolled_at ? "inProgress" : "notAccepted";
}

function orbAmount(quest) {
  return rewardList(quest).reduce((total, reward) => {
    const label = reward.type === 4 && /(\d[\d,]*)\s*orbs?\b/i.exec(reward.messages?.name);
    return total + ((isNitro && reward.premium_orb_quantity) || reward.orb_quantity ||
      (label ? Number(label[1].replace(/,/g, "")) : 0));
  }, 0);
}

function rewardLine(quest) {
  const orbs = orbAmount(quest);
  const other = rewardList(quest)
    .map(reward => safeText(reward.messages?.name))
    .filter(name => name && !/^[\d,]+\s*orbs?$/i.test(name));
  return [orbs ? `${formatNumber(orbs)} Orbs` : "", other.slice(0, 2).join(", ")].filter(Boolean).join(" · ");
}

function compareText(left, right) {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortEntries(list) {
  return list.sort((leftEntry, rightEntry) => {
    const left = latest.get(leftEntry.id);
    const right = latest.get(rightEntry.id);
    // Infinity - Infinity is NaN, which falls through to the name like a tie.
    return (S.questSort === "orbs" && orbAmount(right) - orbAmount(left)) ||
      expiryMs(left) - expiryMs(right) ||
      compareText(questName(left), questName(right)) ||
      compareText(left.id, right.id);
  });
}

function queuedEntries() {
  return sortEntries([...entries.values()].filter(entry => entry.state === "queued"));
}

// Formatting

function formatNumber(value) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatDuration(seconds) {
  const value = Math.max(0, Math.floor(seconds));
  const days = Math.floor(value / 86400);
  const hours = Math.floor((value % 86400) / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  return minutes ? `${minutes}m` : `${value}s`;
}

function clock(seconds) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function progressPercent(entry) {
  return entry.target ? Math.min(100, Math.floor((entry.done / entry.target) * 100)) : 0;
}

function expiryLabel(quest) {
  const deadline = expiryMs(quest);
  if (deadline === Infinity) return "No end date";
  const left = (deadline - Date.now()) / 1000;
  return left > 0 ? `Ends in ${formatDuration(left)}` : "Expired";
}

// Per-account storage

const storageKey = name => `${name}:${userId}`;
const getIgnored = () => phoenix.storage.get(storageKey("ignored")) ?? [];
const setIgnored = ids => phoenix.storage.set(storageKey("ignored"), ids);
const getStats = () => ({ completed: 0, claimed: 0, orbs: 0, ...phoenix.storage.get(storageKey("stats")) });

function bumpStats(field, amount = 1) {
  const stats = getStats();
  stats[field] += amount;
  phoenix.storage.set(storageKey("stats"), stats);
}

function blockEnrollment(until) {
  if (!(until > Math.max(blockedUntil, Date.now()))) return;
  blockedUntil = until;
  phoenix.storage.set(storageKey("blockedUntil"), until);
}

// Account guards. Every request belongs to an operation, checked before and after it is sent.

class Stopped extends Error {}
class Permanent extends Error {}

class HttpError extends Error {
  constructor(status, body, where) {
    super(`${body?.message ?? `HTTP ${status}`} (${where})`);
    this.status = status;
    this.body = body;
  }
}

function makeOperation(flags) {
  return { generation, userId, cancelled: false, ...flags };
}

function operationIsLive(operation) {
  return !operation.cancelled && operation.generation === generation &&
    (operation.cleanup || (!unloaded && !halted && (operation.readOnly || S.unlocked)));
}

async function checkOperation(operation) {
  if (!operationIsLive(operation)) throw new Stopped();

  let me;
  try {
    me = await phoenix.discord.me();
  } catch (error) {
    throw new Error(`could not verify the active account: ${error}`);
  }

  if (!me?.id) throw new Stopped();
  if (String(me.id) !== operation.userId) {
    resetForAccount(String(me.id));
    throw new Stopped();
  }
  if (!operationIsLive(operation)) throw new Stopped();
}

async function sleepChecked(milliseconds, operation) {
  for (let remaining = milliseconds; remaining > 0; remaining -= 2000) {
    if (!operationIsLive(operation)) throw new Stopped();
    await phoenix.sleep(Math.min(remaining, 2000));
  }
  if (!operationIsLive(operation)) throw new Stopped();
}

function fromOtherAccount(statuses) {
  return statuses.some(status => status?.user_id && String(status.user_id) !== userId);
}

function resume() {
  halted = null;
}

// Discord API

function readJson(response) {
  try { return response.json(); } catch (_) { return null; }
}

async function api(method, path, body, operation, { attempts = 1, retry = false, onRateLimit } = {}) {
  for (let attempt = 1; ; attempt++) {
    await checkOperation(operation);

    const canRetry = attempt < attempts;
    const backOff = reason => {
      log.warn(TAG, `${reason} on ${path}; retry ${attempt}/${attempts - 1}`);
      return sleepChecked(1500 * 2 ** (attempt - 1) + rand(0, 800), operation);
    };

    let response;
    if (path === QUEST_LIST) ownListRequests++;
    try {
      response = await (body ? phoenix.discord[method](path, body) : phoenix.discord[method](path));
    } catch (error) {
      if (!operationIsLive(operation)) throw new Stopped();
      if (!retry || !canRetry) throw error;
      await backOff(`network error (${error})`);
      continue;
    } finally {
      if (path === QUEST_LIST) ownListRequests--;
    }

    await checkOperation(operation);
    const json = readJson(response);

    if (response.ok) {
      if (path.startsWith("/quests/") && fromOtherAccount([json?.user_status ?? json])) {
        log.warn(TAG, `${path} answered for another account; stopping until the switch settles`);
        stopAll("reply for another account");
        throw new Stopped();
      }
      return json ?? {};
    }

    if (response.status === 401) {
      halted = "Stopped after Discord answered 401 (unauthorized). Press Refresh or Start to try again.";
      log.error(TAG, `401 on ${path}; halting all quest automation`);
      stopAll("401");
      notify("Quest automation stopped", "Discord answered 401 (unauthorized). Nothing more is sent until you press Refresh or Start.");
      throw new Permanent("Discord answered 401 (unauthorized)");
    }

    if (response.status === 429) {
      const wait = Math.max(1, Number(json?.retry_after) || 5);
      onRateLimit?.(wait);
      if (canRetry && wait <= MAX_RATE_LIMIT_WAIT) {
        log.warn(TAG, `rate-limited on ${path}; waiting ${formatDuration(wait)}`);
        await sleepChecked(wait * 1000 + rand(250, 1200), operation);
        continue;
      }
    } else if (response.status >= 500 && retry && canRetry) {
      await backOff(`server error ${response.status}`);
      continue;
    }

    throw new HttpError(response.status, json, path);
  }
}

const get = (path, operation, attempts) => api("get", path, null, operation, { attempts, retry: true });
const post = (path, body, operation, options) => api("post", path, body, operation, options);

// Choosing what to run

function pickTask(quest) {
  const tasks = taskMap(quest);
  const usable = TASK_ORDER.filter(name => tasks[name]?.target > 0);
  const name = usable.find(task => S.types.includes(KINDS[task])) ?? usable[0] ?? Object.keys(tasks)[0];
  return { name, kind: KINDS[name], target: tasks[name]?.target ?? 0 };
}

function applicationIdFor(quest, task) {
  return taskMap(quest)[task].applications?.[0]?.id ?? quest.config.application?.id;
}

function rewardAllowed(quest) {
  const rewards = rewardList(quest);
  return !S.rewards.length || !rewards.length || rewards.some(reward => S.rewards.includes(String(reward.type)));
}

// Why the plugin can't do this quest, or null when it can.
function blockerFor(quest, task, manual) {
  if (questStage(quest) === "expired") return "quest has expired";
  if (getIgnored().includes(quest.id)) return "skipped by you";
  if (!task.kind || !task.target) return `unsupported task (${task.name ?? "none found"})`;
  if (task.kind === "stream") return "needs a real Go Live session with a viewer";
  if (!manual && !rewardAllowed(quest)) return "reward type filtered in settings";
  if (!S.types.includes(task.kind)) return `enable ${TYPE_SETTING[task.kind]} in Quest types`;
  return null;
}

// Why a quest the plugin can do is waiting for you to press Start, or null.
function holdFor(quest, manual, wasQueuedByHand) {
  if (!userStatus(quest).enrolled_at && !S.autoEnroll && !manual) return "not accepted yet";
  if (!S.unlocked) return "automation is locked";
  return S.autoComplete || manual || wasQueuedByHand ? null : "ready to start";
}

function ingest(quests, manual = false) {
  for (const quest of quests) {
    if (!quest?.id) continue;
    latest.set(quest.id, quest);

    const previous = entries.get(quest.id);
    const status = userStatus(quest);
    const finished = !!(status.completed_at || status.claimed_at);

    // A live runner keeps its entry, and a failed quest waits before it is retried.
    if (!finished && previous && (previous.state === "running" || (previous.state === "failed" && !manual &&
        (previous.permanent || Date.now() - previous.failedAt < RETRY_FAILED_AFTER)))) {
      previous.done = Math.max(previous.done, progressOf(status, previous.task));
      continue;
    }
    if (finished && previous && isActive(previous)) previous.cancelled = true;

    const task = pickTask(quest);
    const wasQueuedByHand = previous?.state === "queued" && previous.manual;
    const blocker = finished ? null : blockerFor(quest, task, manual);
    const hold = finished ? null : blocker ?? holdFor(quest, manual, wasQueuedByHand);
    entries.set(quest.id, {
      ...makeOperation(),
      id: quest.id,
      name: questName(quest),
      kind: task.kind,
      task: task.name,
      target: task.target,
      done: finished ? task.target : progressOf(status, task.name),
      eta: null,
      state: finished ? "completed" : hold ? "skipped" : "queued",
      error: hold,
      needsYou: !!blocker,
      manual: manual || wasQueuedByHand,
      permanent: false,
      failedAt: 0,
      claimTried: previous?.claimTried ?? false,
      claimError: previous?.claimError ?? null,
    });

    if (questStage(quest) === "ready" && S.unlocked && S.claim && !entries.get(quest.id).claimTried) {
      autoClaim(quest, makeOperation());
    }
  }

  pump();
  refreshButtons(true);
}

function reingest() {
  ingest([...latest.values()]);
}

// Refreshing and account changes

function resetForAccount(nextUserId) {
  if (nextUserId === userId) return;

  generation++;
  activeRun = activeClaimBatch = activeScan = halted = null;
  claimJobs.clear();
  entries.clear();
  latest.clear();
  userId = nextUserId;
  isNitro = false;
  lastUpdated = 0;
  blockedUntil = phoenix.storage.get(storageKey("blockedUntil")) ?? 0;

  log.info(TAG, `active account changed; quest state reset for ${userId}`);
  repaint();
}

async function syncAccount() {
  let me = null;
  try {
    me = await phoenix.discord.me();
  } catch (error) {
    log.warn(TAG, "could not read active account", String(error));
  }
  if (unloaded || !me?.id) return false;

  resetForAccount(String(me.id));
  isNitro = me.premium_type > 0;
  return true;
}

async function performRefresh(operation, source, manual) {
  const toast = text => { if (source === "manual") ui.toast(text); };
  try {
    const data = await get(QUEST_LIST, operation, 3);
    if (!Array.isArray(data.quests)) throw new Error("Discord returned an unexpected quest list");
    if (fromOtherAccount(data.quests.map(userStatus))) {
      log.info(TAG, `refresh (${source}): Discord answered for another account; ignored`);
      return false;
    }
    blockEnrollment(Date.parse(data.quest_enrollment_blocked_until));

    if (lastUpdated) {
      for (const quest of data.quests) {
        const old = latest.get(quest.id);
        const status = userStatus(quest);
        if (!old && !status.completed_at && !status.claimed_at) notify("New quest", questName(quest));
        if (old && !userStatus(old).completed_at && status.completed_at) notify("Quest ready to claim", questName(quest));
      }
    }

    const present = new Set(data.quests.map(quest => quest.id));
    for (const [id, entry] of entries) {
      const keep = entry.state === "running" || (S.showClaimed && questStage(latest.get(id)) === "claimed");
      if (present.has(id) || keep) continue;
      entries.delete(id);
      latest.delete(id);
    }
    ingest(data.quests, manual);
    lastUpdated = Date.now();

    log.info(TAG, `refreshed ${data.quests.length} quests (${source})`);
    repaint();
    toast(`${data.quests.length} quests loaded`);
    return true;
  } catch (error) {
    if (operationIsLive(operation)) {
      log.warn(TAG, `quest refresh failed (${source})`, error.message);
      toast(`Couldn't refresh quests: ${error.message}`);
    }
    return false;
  }
}

// Only a "manual" source shows toasts and lifts a 401 halt.
async function refreshQuests(source, queueAll = false) {
  if (source === "manual") resume();
  if (unloaded || halted) return false;
  if (!(await syncAccount())) {
    if (source === "manual") ui.toast("Discord is still loading. Try again in a moment.");
    return false;
  }

  if (!activeScan) {
    const scan = performRefresh(makeOperation({ readOnly: true }), source, queueAll).finally(() => {
      if (activeScan === scan) activeScan = null;
    });
    activeScan = scan;
  }
  return activeScan;
}

function notify(title, body) {
  if (S.notifications && !unloaded) ui.notify({ title, body, durationMs: 6000, onPress: openBoard });
}

// Claiming

function questBody(quest) {
  return {
    location: LOCATION,
    is_targeted: false,
    metadata_sealed: null,
    traffic_metadata_raw: quest.traffic_metadata_raw ?? null,
    traffic_metadata_sealed: quest.traffic_metadata_sealed ?? null,
  };
}

// Discord's own view of a quest right now, or undefined when it can't be read.
async function refetchQuest(id, operation) {
  try {
    const { quests } = await get(QUEST_LIST, operation, 2);
    const fresh = quests?.find(quest => quest.id === id);
    if (fresh) latest.set(id, fresh);
    return fresh;
  } catch (error) {
    if (error instanceof Stopped) throw error;
    log.warn(TAG, `could not verify quest ${id}`, error.message);
  }
}

async function claimQuest(quest, operation) {
  const { id } = quest;
  const jobKey = `${operation.userId}:${id}`;
  if (claimJobs.has(jobKey)) return "busy";
  if (!operationIsLive(operation)) return "stopped";
  claimJobs.add(jobKey);

  const entry = entries.get(id);
  entry.claimTried = true;
  try {
    const result = await post(`/quests/${id}/claim-reward`, {
      ...questBody(quest),
      platform: quest.config?.rewards_config?.platforms?.[0] ?? 0,
      metadata_raw: null,
    }, operation, { attempts: 2 });

    let status = result.claimed_at ? result : userStatus(result);
    if (!status.claimed_at) status = userStatus(await refetchQuest(id, operation));
    if (!status.claimed_at) {
      entry.claimError = "Discord hasn't confirmed this claim yet. Refresh before trying again.";
      return "pending";
    }

    const known = latest.get(id) ?? quest;
    latest.set(id, { ...known, user_status: { ...userStatus(known), ...status } });
    entry.claimError = null;
    bumpStats("claimed");
    bumpStats("orbs", orbAmount(quest));
    log.info(TAG, `claimed "${questName(quest)}"`);
    return "ok";
  } catch (error) {
    if (error instanceof Stopped) return "stopped";
    const captcha = !!(error.body?.captcha_key || error.body?.captcha_sitekey);
    entry.claimError = captcha
      ? "Discord requested a captcha. Claim this one on Discord's own Quests page."
      : `Couldn't claim: ${error.message}`;
    log.warn(TAG, `couldn't claim "${questName(quest)}"`, captcha ? "captcha required" : error.message);
    return captcha ? "captcha" : "error";
  } finally {
    claimJobs.delete(jobKey);
    repaint();
  }
}

async function autoClaim(quest, operation) {
  if (await claimQuest(quest, operation) === "captcha") notify(CLAIM_IN_DISCORD, questName(quest));
}

async function claimBatch(quests, reopenBoard = false) {
  if (activeClaimBatch) return ui.toast("Already claiming");

  // Close the board so nothing covers a captcha.
  pageHandle?.close();
  pageHandle = null;

  const operation = makeOperation();
  activeClaimBatch = operation;
  ui.toast(quests.length > 1 ? `Claiming ${quests.length} quests` : `Claiming ${questName(quests[0])}`);

  const results = [];
  try {
    for (const quest of quests) {
      if (results.length) await sleepChecked(rand(1500, 3000), operation);
      results.push(await claimQuest(quest, operation));
    }
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
  } finally {
    if (activeClaimBatch === operation) activeClaimBatch = null;
  }

  if (!operationIsLive(operation)) return ui.toast("Claiming stopped");

  const count = outcome => results.filter(result => result === outcome).length;
  const ok = count("ok");
  const captcha = count("captcha");
  if (ok === quests.length) {
    const orbs = quests.reduce((sum, quest) => sum + orbAmount(quest), 0);
    ui.toast(orbs ? `Claimed ${formatNumber(orbs)} Orbs` : `Claimed ${ok} ${ok === 1 ? "quest" : "quests"}`);
  } else if (captcha) {
    notify(CLAIM_IN_DISCORD, `Discord requested a captcha for ${captcha} ${captcha === 1 ? "quest" : "quests"}`);
  } else {
    notify("Some claims need attention", `${ok} claimed · ${count("pending")} not confirmed · ${quests.length - ok - count("pending")} failed`);
  }

  await refreshQuests("verification");
  if (reopenBoard && !captcha) openBoard();
}

// Runners. Each returns whether Discord's replies said the quest is complete.

async function runVideo(quest, entry) {
  const enrolledAt = Date.parse(userStatus(quest).enrolled_at) || Date.now();
  const report = async timestamp =>
    !!(await post(`/quests/${entry.id}/video-progress`, { timestamp }, entry, RETRY)).completed_at;

  // Kept apart from entry.done, which a refresh can move mid-run.
  let done = entry.done;
  while (entry.target - done >= 1) {
    // Never report more than 8 seconds ahead of the time since you accepted.
    const cap = (Date.now() - enrolledAt) / 1000 + 8;
    const catchup = S.videoPace === "catchup";
    const step = catchup ? Math.min(45, Math.max(7, cap - done)) : 7;
    const next = Math.min(entry.target, done + step, cap);

    if (next - done >= 1) {
      const completed = await report(next + (next < entry.target ? Math.random() : 0));
      entry.done = done = next;
      if (completed || userStatus(latest.get(entry.id)).completed_at) {
        entry.done = entry.target;
        return true;
      }
    }

    const fast = catchup && cap - done > 7;
    entry.eta = fast ? (entry.target - done) / 10 : (entry.target - done) * 1.05;
    refreshButtons();
    await sleepChecked(fast ? rand(2500, 4500) : rand(6000, 8500), entry);
  }

  return report(entry.target);
}

function stallReason(entry) {
  if (entry.kind !== "play") return "Discord isn't counting this activity's heartbeats.";
  return phoenix.platform === "windows"
    ? "Discord isn't counting this game's heartbeats. It may want the game actually running."
    : "Discord isn't counting game heartbeats from this device. Game quests generally only count on Discord for Windows, with the game running.";
}

async function runHeartbeat(entry, extra) {
  const beat = async (terminal, options = RETRY) => {
    const reply = await post(`/quests/${entry.id}/heartbeat`, { ...extra, terminal }, entry, options);
    return reply.user_status ?? reply;
  };
  const deadline = Date.now() + Math.max(15 * 60, entry.target * 3) * 1000 + STALL_MS;
  let movedAt = Date.now();

  for (;;) {
    const status = await beat(false);
    const reported = progressOf(status, entry.task);
    if (reported > entry.done) {
      entry.done = reported;
      movedAt = Date.now();
    }
    entry.eta = Math.max(0, entry.target - entry.done);

    if (status.completed_at || entry.done >= entry.target) {
      const last = await beat(true);
      entry.done = entry.target;
      return !!(status.completed_at || last.completed_at);
    }
    if (Date.now() - movedAt > STALL_MS || Date.now() > deadline) {
      // Best effort: the quest has already failed.
      try { await beat(true, { attempts: 1 }); } catch (_) {}
      throw new Permanent(stallReason(entry));
    }

    refreshButtons();
    await sleepChecked(rand(18000, 24000), entry);
  }
}

async function activityStreamKey(operation) {
  const channels = await get("/users/@me/channels", operation, 3);
  const dm = Array.isArray(channels) && channels.find(channel => channel.type === 1 || channel.type === 3);
  if (!dm) throw new Permanent("this activity task needs at least one existing DM");
  return `call:${dm.id}:1`;
}

async function activityFetch(appId, path, body, headers, operation) {
  await checkOperation(operation);
  const response = await phoenix.fetch(`https://${appId}.discordsays.com/.proxy/acf/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  await checkOperation(operation);

  const json = readJson(response);
  if (!response.ok) throw new HttpError(response.status, json, "activity server");
  return json ?? {};
}

async function grantsFor(appId, operation) {
  const grants = await get("/oauth2/tokens", operation, 2);
  if (!Array.isArray(grants)) throw new Error("Discord did not return the authorized-app list");
  return grants.filter(grant => grant.application?.id === appId).map(grant => grant.id);
}

async function runAchievement(quest, entry) {
  const appId = String(applicationIdFor(quest, entry.task));
  // The id becomes a hostname, so nothing but a snowflake may pass.
  if (!/^[1-9]\d{4,19}$/.test(appId)) throw new Permanent("quest does not contain a valid activity application id");

  const before = await grantsFor(appId, entry);
  // From here on `finally` always looks for a new grant: Discord may create one
  // even when its reply never arrives.
  try {
    const scope = encodeURIComponent("identify applications.entitlements");
    const { location } = await post(
      `/oauth2/authorize?client_id=${appId}&response_type=code&scope=${scope}&state=`, { authorize: true }, entry);
    const code = /[?&]code=([^&#]+)/.exec(location)?.[1];
    if (!code) throw new Error("Discord did not return an authorization code");
    entry.done = Math.max(entry.done, entry.target * 0.25);
    refreshButtons();

    const headers = { "X-Discord-Quest-ID": entry.id };
    try {
      const { ticket } = await post(`/applications/${appId}/proxy-tickets`, {}, entry);
      if (ticket) {
        headers.Referer = `https://${appId}.discordsays.com/?instance_id=example-cl-instance&platform=${MOBILE ? "mobile" : "desktop"}&discord_proxy_ticket=${encodeURIComponent(ticket)}`;
      }
    } catch (error) {
      if (error instanceof Stopped) throw error;
      if (error.status === 403 && error.body?.code === 50165) {
        throw new Permanent("the activity is age-gated or no longer available");
      }
      log.warn(TAG, `activity ${appId} did not provide a proxy ticket`, error.message);
    }

    const { token } = await activityFetch(appId, "authorize", { code: decodeURIComponent(code) }, headers, entry);
    if (!token) throw new Error("the activity rejected its authorization response");
    entry.done = Math.max(entry.done, entry.target * 0.6);
    refreshButtons();

    const progress = await activityFetch(appId, "quest/progress",
      { progress: entry.target, quest_id: entry.id }, { ...headers, "X-Auth-Token": token }, entry);
    if (progress.status !== "ok") {
      throw new Error(`activity progress was not accepted: ${JSON.stringify(progress).slice(0, 100)}`);
    }
    entry.done = entry.target;
    return true;
  } finally {
    await removeNewGrants(appId, before, entry);
  }
}

async function removeNewGrants(appId, before, entry) {
  // After a switch the grants we would see belong to someone else.
  if (userId !== entry.userId || (generation !== entry.generation && !unloaded)) {
    log.warn(TAG, `account changed before activity authorization cleanup for ${appId}`);
    notify("Check Authorized Apps", "The account changed before a temporary activity authorization could be removed.");
    return;
  }

  const operation = makeOperation({ cleanup: true });
  try {
    for (const id of await grantsFor(appId, operation)) {
      if (before.includes(id)) continue;
      await api("delete", `/oauth2/tokens/${encodeURIComponent(id)}`, null, operation);
      log.info(TAG, `removed temporary activity authorization for app ${appId}`);
    }
  } catch (error) {
    log.error(TAG, `could not remove temporary authorization for app ${appId}`, error.message);
    notify("Remove an authorized app", `Couldn't clean up after ${entry.name}. Check Discord Settings → Authorized Apps.`);
  }
}

// Running the queue

async function acceptQuest(quest, entry) {
  log.info(TAG, `enrolling in "${entry.name}"`);
  const result = await post(`/quests/${entry.id}/enroll`, questBody(quest), entry, {
    attempts: 2,
    onRateLimit: wait => blockEnrollment(Date.now() + wait * 1000),
  });
  const status = result.enrolled_at ? result : userStatus(result);
  if (!status.enrolled_at) throw new Error("Discord did not confirm quest enrollment");

  const accepted = { ...quest, user_status: { ...userStatus(quest), ...status } };
  latest.set(entry.id, accepted);
  return accepted;
}

async function runTask(quest, entry) {
  if (entry.kind === "video") return runVideo(quest, entry);
  if (entry.task === "ACHIEVEMENT_IN_ACTIVITY") return runAchievement(quest, entry);
  if (entry.kind === "activity") return runHeartbeat(entry, { stream_key: await activityStreamKey(entry) });
  return runHeartbeat(entry, { application_id: applicationIdFor(quest, entry.task) });
}

async function runQuest(entry) {
  activeRun = entry;
  entry.state = "running";
  entry.eta = estimate(entry);
  repaint();

  try {
    let quest = latest.get(entry.id);
    if (!userStatus(quest).enrolled_at) {
      if (Date.now() < blockedUntil) {
        entry.state = "waiting";
        entry.error = `Discord blocks accepting quests for another ${formatDuration((blockedUntil - Date.now()) / 1000)}`;
        return;
      }
      quest = await acceptQuest(quest, entry);
    }

    log.info(TAG, `starting "${entry.name}" with ${entry.task} (${entry.done}/${entry.target})`);
    const reported = await runTask(quest, entry);

    // Replies only hint at completion. What counts is the quest list.
    let status = userStatus(await refetchQuest(entry.id, entry));
    if (!status.completed_at && reported) {
      await sleepChecked(1500, entry);
      status = userStatus(await refetchQuest(entry.id, entry));
    }

    if (status.completed_at) {
      entry.state = "completed";
      bumpStats("completed");
      log.info(TAG, `Discord confirmed completion of "${entry.name}"`);
      const done = latest.get(entry.id);
      notify("Quest completed", [entry.name, rewardLine(done)].filter(Boolean).join(" · "));
      if (S.claim && !status.claimed_at) await autoClaim(done, entry);
    } else if (reported && entry.task === "ACHIEVEMENT_IN_ACTIVITY") {
      throw new Permanent("Discord didn't count it, though the activity accepted the progress. Press Retry to run it again.");
    } else {
      entry.state = "waiting";
      entry.error = "Progress sent, but Discord hasn't confirmed it. Refresh later.";
      log.warn(TAG, `completion of "${entry.name}" is not confirmed by Discord`);
      notify("Completion not confirmed", entry.name);
    }
  } catch (error) {
    if (error instanceof Stopped) {
      if (entry.state === "running") entry.state = "stopped";
      return;
    }
    entry.state = "failed";
    entry.permanent = error instanceof Permanent;
    entry.failedAt = Date.now();
    entry.error = error.message;
    log.error(TAG, `quest "${entry.name}" failed`, entry.error);
    notify("Quest failed", `${entry.name}: ${entry.error}`);
  } finally {
    if (activeRun === entry) activeRun = null;
    if (entry.generation === generation) {
      repaint();
      pump();
    }
  }
}

function pump() {
  if (unloaded || halted || !S.unlocked || activeRun) return;
  const [next] = queuedEntries();
  if (next) runQuest(next);
}

function stopAll(reason) {
  for (const entry of entries.values()) {
    if (isActive(entry)) Object.assign(entry, { cancelled: true, state: "stopped" });
  }
  if (activeClaimBatch) activeClaimBatch.cancelled = true;
  log.info(TAG, `stopped automation (${reason})`);
  repaint();
}

function stopQuest(entry) {
  Object.assign(entry, { cancelled: true, state: "stopped" });
  repaint();
}

function startQuest(id) {
  resume();
  if (!S.unlocked) {
    ui.toast("Turn on \"I understand the risk\" first");
    return false;
  }

  const quest = latest.get(id);
  if (["ready", "claimed"].includes(questStage(quest))) {
    ui.toast("This quest is already completed");
    return false;
  }

  setIgnored(getIgnored().filter(value => value !== id));
  ingest([quest], true);
  redraw();

  const entry = entries.get(id);
  if (isActive(entry)) return true;
  ui.toast(`${entry.name}: ${entry.error}`);
  return false;
}

function skipQuest(id) {
  setIgnored([...new Set([...getIgnored(), id])]);
  Object.assign(entries.get(id), { cancelled: true, state: "skipped", needsYou: true, error: "skipped by you" });
  repaint();
}

function unskipQuest(id) {
  setIgnored(getIgnored().filter(value => value !== id));
  if (latest.has(id)) ingest([latest.get(id)]);
  redraw();
}

function estimate(entry) {
  if (entry.state === "running" && entry.eta !== null) return entry.eta;
  if (entry.task === "ACHIEVEMENT_IN_ACTIVITY") return 15;

  const remaining = Math.max(0, entry.target - entry.done);
  if (entry.kind !== "video") return remaining + 20;

  const enrolledAt = Date.parse(userStatus(latest.get(entry.id)).enrolled_at);
  const ahead = S.videoPace === "catchup" && enrolledAt
    ? Math.max(0, Math.min(remaining, (Date.now() - enrolledAt) / 1000 + 8 - entry.done))
    : 0;
  return ahead / 10 + (remaining - ahead) * 1.05;
}

// Header button and now-playing panel

function mountHeaderButton() {
  headerHandle?.();
  headerHandle = S.headerButton ? ui.addHeaderButton({ icon: ICON, label: "Quests", onPress: openBoard }) : null;
  refreshButtons(true);
}

function refreshButtons(force = false) {
  if (unloaded || (!force && Date.now() - lastPaint < 1800)) return;
  lastPaint = Date.now();

  const running = activeRun?.state === "running";
  const claimable = byColumn().claim.length;
  headerHandle?.update({
    label: running ? `Quests · ${progressPercent(activeRun)}%` : claimable ? `Quests · ${claimable} to claim` : "Quests",
    tint: running ? TINT_RUNNING : claimable ? TINT_CLAIM : null,
  });
  paintNowPlaying();
}

function paintNowPlaying() {
  const running = activeRun;
  if (!S.nowPlaying || running?.state !== "running") {
    panelHandle?.update(null);
    return;
  }

  const queued = queuedEntries().length;
  const percent = progressPercent(running);
  const panel = {
    title: running.name,
    subtitle: [rewardLine(latest.get(running.id)), KIND_LABEL[running.kind], queued ? `+${queued} queued` : ""].filter(Boolean).join(" · "),
    progress: {
      value: percent / 100,
      start: running.task === "ACHIEVEMENT_IN_ACTIVITY" ? `${percent}%` : clock(running.done),
      end: `-${clock(running.eta)}`,
    },
    buttons: [
      { label: "Board", onPress: openBoard },
      { label: "Stop", onPress() { stopQuest(running); } },
    ],
  };
  if (panelHandle) panelHandle.update(panel);
  else panelHandle = ui.addUserPanel(panel);
}

function repaint() {
  refreshButtons(true);
  redraw();
}

// Board

function byColumn() {
  const columns = { claim: [], todo: [], needs: [], claimed: [] };
  for (const entry of sortEntries([...entries.values()])) {
    const stage = questStage(latest.get(entry.id));
    if (stage === "ready") columns.claim.push(entry);
    else if (stage === "claimed") columns.claimed.push(entry);
    else if (stage !== "expired") columns[entry.needsYou || entry.permanent ? "needs" : "todo"].push(entry);
  }

  const rank = ["running", "queued", "waiting", "stopped", "skipped", "failed"];
  columns.todo.sort((left, right) => rank.indexOf(left.state) - rank.indexOf(right.state));
  return columns;
}

function orbsIn(list, suffix) {
  const orbs = list.reduce((sum, entry) => sum + orbAmount(latest.get(entry.id)), 0);
  return orbs ? `${formatNumber(orbs)} Orbs ${suffix}` : "No Orb rewards";
}

function overview({ claim, todo, needs }) {
  const counts = { inProgress: 0, notAccepted: 0, expired: 0, claimed: 0 };
  for (const quest of latest.values()) counts[questStage(quest)]++;
  const eta = todo.filter(isActive).reduce((sum, entry) => sum + estimate(entry) + 5, 0);
  const stats = getStats();

  const lines = [
    `${claim.length} ready to claim · ${todo.length} in the queue · ${needs.length} need you`,
    `${latest.size} tracked: ${counts.inProgress} in progress, ${counts.notAccepted} not accepted, ${counts.expired} expired, ${counts.claimed} claimed`,
    `Sorted by ${S.questSort === "orbs" ? "Orb value" : "expiry"} · Last refresh ${lastUpdated ? `${new Date(lastUpdated).toISOString().slice(0, 16).replace("T", " ")} UTC` : "never"}`,
  ];
  if (halted) lines.push(halted);
  if (!S.unlocked) lines.push("Automation is locked, tracking only");
  else if (!S.autoComplete) lines.push("Manual mode: press Start on a quest to queue it");
  if (eta) lines.push(`About ${formatDuration(eta)} left in the queue`);
  if (blockedUntil > Date.now()) lines.push(`Discord blocks accepting quests for another ${formatDuration((blockedUntil - Date.now()) / 1000)}`);
  if (stats.completed || stats.claimed) {
    lines.push(`This account so far: ${stats.completed} completed, ${stats.claimed} claimed, ${formatNumber(stats.orbs)} Orbs`);
  }
  return { type: "text", title: orbsIn([...claim, ...todo], "in tracked quests"), text: lines.join("\n") };
}

function stateLine(entry, position) {
  const percent = progressPercent(entry);
  switch (entry.state) {
    case "running": {
      const filled = Math.round((percent / 100) * 12);
      return `${"▰".repeat(filled)}${"▱".repeat(12 - filled)} ${percent}% · ${formatDuration(entry.eta)} left`;
    }
    case "queued": return `${position === 1 ? "Up next" : `#${position} in the queue`} · about ${formatDuration(estimate(entry))}`;
    case "stopped": return `Stopped at ${percent}% · about ${formatDuration(estimate(entry))} left`;
    case "failed": return `Failed: ${entry.error}`;
    default: return entry.error;
  }
}

function boardSections() {
  const columns = byColumn();
  const { claim, todo, needs, claimed } = columns;
  const text = (title, body) => ({ type: "text", title, text: body });
  const row = buttons => ({ type: "buttons", buttons });
  const forEach = (verb, list, action) => list.length
    ? [row(list.map(({ id, name }) => ({
        label: `${verb} ${name.length > 22 ? `${name.slice(0, 21)}…` : name}`,
        onPress() { action(id); },
      })))]
    : [];

  const sections = [
    overview(columns),
    row([
      { label: "Refresh", onPress() { refreshQuests("manual"); } },
      ...(claim.length && S.unlocked ? [{ label: `Claim all (${claim.length})`, onPress() { claimBatch(claim.map(entry => latest.get(entry.id)), true); } }] : []),
      ...(todo.some(isActive) ? [{ label: "Stop all", danger: true, onPress() { stopAll("stopped from board"); } }] : []),
    ]),
  ];
  if (!entries.size) return [...sections, text("No quests loaded", "Press Refresh to load them")];

  if (claim.length) {
    sections.push(text(`Ready to claim · ${claim.length}`, S.unlocked ? orbsIn(claim, "waiting") : "Claim these in Discord, or turn on automation in settings"));
    for (const entry of claim) {
      const quest = latest.get(entry.id);
      sections.push(text(entry.name, [rewardLine(quest), entry.claimError, expiryLabel(quest)].filter(Boolean).join("\n")));
      if (S.unlocked) sections.push(row([{ label: entry.claimError ? "Try claim again" : "Claim", onPress() { claimBatch([quest], true); } }]));
    }
  }

  sections.push(text(`Queue · ${todo.length}`, todo.length ? orbsIn(todo, "to earn") : "Nothing queued"));
  let position = 0;
  for (const entry of todo) {
    const quest = latest.get(entry.id);
    if (entry.state === "queued") position++;
    const progress = entry.task !== "ACHIEVEMENT_IN_ACTIVITY" && `${clock(entry.done)} of ${clock(entry.target)}`;
    const start = entry.state === "failed" ? "Retry" : userStatus(quest).enrolled_at ? "Start" : "Accept & start";
    sections.push(
      text(entry.name, `${[rewardLine(quest), KIND_LABEL[entry.kind], progress, expiryLabel(quest)].filter(Boolean).join(" · ")}\n${stateLine(entry, position)}`),
      row([
        isActive(entry)
          ? { label: "Stop", onPress() { stopQuest(entry); } }
          : { label: start, onPress() { startQuest(entry.id); } },
        { label: "Skip", danger: true, onPress() { skipQuest(entry.id); } },
      ]),
    );
  }

  if (needs.length) {
    const ignored = getIgnored();
    sections.push(
      text(`Needs you · ${needs.length}`, needs.map(entry => `${entry.name}: ${entry.error}`).join("\n")),
      ...forEach("Retry", needs.filter(entry => S.unlocked && entry.state === "failed"), startQuest),
      ...forEach("Unskip", needs.filter(entry => ignored.includes(entry.id)), unskipQuest),
    );
  }

  if (claimed.length && S.showClaimed) {
    sections.push(text(`Claimed · ${claimed.length}`, claimed.map(entry => [entry.name, rewardLine(latest.get(entry.id))].filter(Boolean).join(": ")).join("\n")));
  }
  return sections;
}

function openBoard() {
  if (unloaded) return;
  pageHandle?.close();
  pageHandle = ui.openPage({ title: "Questification", sections: boardSections() });
}

function redraw() {
  if (pageHandle) openBoard();
}

// Commands

function statusText() {
  const columns = byColumn();
  const { claim, todo, needs } = columns;
  const { title, text } = overview(columns);
  const queued = todo.filter(entry => entry.state === "queued");
  return [
    title,
    text,
    ...claim.slice(0, 5).map(entry => `${entry.name}: ready to claim`),
    ...todo.slice(0, 7).map(entry => `${entry.name}: ${stateLine(entry, queued.indexOf(entry) + 1)}`),
    ...needs.slice(0, 4).map(entry => `${entry.name}: ${entry.error}`),
    ...(claim.length > 5 || todo.length > 7 || needs.length > 4 ? ["Open /quests board for the full list"] : []),
  ].join("\n").slice(0, 1900);
}

const allQuests = () => [...latest.values()];
const ignoredQuests = () => getIgnored().map(id => latest.get(id) ?? { id });

function matchQuests(input, pool) {
  const text = input.trim().toLowerCase();
  return pool.filter(quest => questName(quest).toLowerCase().includes(text));
}

function findQuest(input, pool) {
  const text = input.trim().toLowerCase();
  return pool.find(quest => quest.id === text) ??
    pool.find(quest => questName(quest).toLowerCase() === text) ??
    matchQuests(input, pool)[0];
}

function questOption(pool) {
  return [{
    name: "quest",
    description: "Quest name",
    type: "text",
    required: true,
    autocomplete: typed => matchQuests(typed, pool()).slice(0, 25)
      .map(quest => ({ name: questName(quest).slice(0, 100), value: quest.id })),
  }];
}

phoenix.commands.register({
  name: "quests",
  description: "Complete and track Discord quests",
  icon: ICON,
  subcommands: [
    { name: "board", description: "Open the quest board" },
    { name: "status", description: "Show quest status and Orb totals" },
    { name: "refresh", description: "Refresh your quest list" },
    { name: "run", description: "Refresh, then accept and queue every quest it can do" },
    { name: "stop", description: "Stop the running quest and the queue" },
    { name: "claim", description: "Claim all completed quests" },
    { name: "start", description: "Start one quest now", options: questOption(allQuests) },
    { name: "skip", description: "Skip one quest", options: questOption(allQuests) },
    { name: "unskip", description: "Allow a skipped quest again", options: questOption(ignoredQuests) },
  ],
  async execute(_, ctx) {
    const subcommand = ctx.subcommand[0];
    const locked = "Automation is locked. Turn on \"I understand the risk\" in the plugin's settings first.";

    switch (subcommand) {
      case "board":
        openBoard();
        return;

      case "status":
        ctx.reply(statusText());
        return;

      case "run":
      case "refresh": {
        const run = subcommand === "run";
        if (run && !S.unlocked) return void ctx.reply(locked);
        const ok = await refreshQuests("manual", run);
        ctx.reply(ok ? statusText() : "Couldn't refresh quests. Try again in a moment.");
        return;
      }

      case "stop":
        stopAll("stopped from /quests stop");
        ctx.reply("Stopped the running quest and the queue.");
        return;

      case "claim": {
        if (!S.unlocked) return void ctx.reply(locked);
        const quests = byColumn().claim.map(entry => latest.get(entry.id));
        if (quests.length) claimBatch(quests);
        ctx.reply(quests.length ? `Claiming ${quests.length} ${quests.length === 1 ? "quest" : "quests"}.` : "Nothing to claim.");
        return;
      }
    }

    // start, skip and unskip take a quest.
    const quest = findQuest(ctx.options.quest, subcommand === "unskip" ? ignoredQuests() : allQuests());
    if (!quest) return void ctx.reply(`No quest matches "${safeText(ctx.options.quest)}".`);
    const name = `**${questName(quest)}**`;
    if (subcommand === "start") {
      ctx.reply(startQuest(quest.id) ? `Queued ${name}.` : `Couldn't start ${name}. The quest board says why.`);
    } else if (subcommand === "skip") {
      skipQuest(quest.id);
      ctx.reply(`Skipping ${name}.`);
    } else {
      unskipQuest(quest.id);
      ctx.reply(`${name} may be queued again.`);
    }
  },
});

// Background refresh and lifecycle

async function restartBackground() {
  const token = ++backgroundGeneration;
  const minutes = Math.round(S.scanEvery);
  if (minutes <= 0) return;
  const every = Math.min(360, Math.max(5, minutes));

  await phoenix.sleep(15000);
  for (let waited = 1; token === backgroundGeneration; waited++) {
    await phoenix.sleep(60000);
    if (token === backgroundGeneration && waited % every === 0) await refreshQuests("background");
  }
}

// Any quest list Discord loads is a cue to fetch our own: on desktop, replies for
// every signed-in account pass through here.
phoenix.discord.onResponse({ method: "GET", pathPrefix: QUEST_LIST }, response => {
  if (!ownListRequests && response.status >= 200 && response.status < 300) refreshQuests("Discord's quest list");
});

phoenix.onAccountSwitch(id => {
  resetForAccount(id);
  refreshQuests("account switch");
});

phoenix.onUnload(() => {
  unloaded = true;
  generation++;
  backgroundGeneration++;
  headerHandle?.();
  panelHandle?.();
  pageHandle?.close();
});

mountHeaderButton();

(async () => {
  // Discord needs a moment to sign in before the first request.
  await phoenix.sleep(12000);
  for (let attempt = 1; !(await refreshQuests("startup")) && attempt < 3; attempt++) await phoenix.sleep(15000);
  if (unloaded) return;
  log.info(TAG, `loaded v${VERSION} on ${phoenix.platform}; ${latest.size} quests`);
  restartBackground();
})();
