"use strict";

const crypto = require("node:crypto");
const { FieldValue } = require("firebase-admin/firestore");
const { setTimeout: sleep } = require("node:timers/promises");

const TOKEN_COLLECTION = "notification_device_tokens";
const SUPPORTED_ROLES = new Set(["farmer", "veterinarian", "seller"]);
const SUPPORTED_LANGUAGES = new Set(["en", "ta", "hi", "id", "kn", "pa", "mr"]);
const hashToken = token => crypto.createHash("sha256").update(token).digest("hex");
const validDeviceToken = token => typeof token === "string" && /^[A-Za-z0-9_:.-]{20,4096}$/.test(token);
const isInvalidFcmTokenError = code => code === "messaging/registration-token-not-registered" ||
  code === "messaging/invalid-registration-token";

function deviceLanguage(value) {
  if (typeof value !== "string") return null;
  const code = value.trim().toLowerCase().replace(/_/g, "-");
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/.test(code)) return null;
  const base = code.split("-")[0];
  return SUPPORTED_LANGUAGES.has(base) ? base : null;
}

const languageTopic = code => "all_users_" + code;
const languages = [...SUPPORTED_LANGUAGES].map(languageTopic);
function desired(data) {
  if (!data.active) return [];
  const language = deviceLanguage(data.preferredLanguage);
  return language ? ["all_users", languageTopic(language)] : ["all_users"];
}

// Written atomically with registration/retirement. Preserve a concurrent worker's
// lease and every language that might have succeeded before an interrupted call.
function pendingTopics(old = {}) {
  const previous = old.topicSync;
  const possible = previous?.possible || (old.active ? desired(old) : []);
  return {
    revision: crypto.randomUUID(), pending: true,
    possible: [...new Set([...possible, ...(previous?.pending ? desired(old) : [])])],
    owner: previous?.owner || null, until: previous?.until || 0,
  };
}

function matches(data) {
  const sync = data.topicSync;
  return sync && !sync.pending && Array.isArray(sync.possible) &&
    sync.possible.join() === desired(data).join();
}

async function claim(db, { ref, expected, fallback }) {
  return db.runTransaction(async tx => {
    const data = (await tx.get(ref)).data();
    if (!data || (expected && (data.userId !== expected.userId ||
        data.active !== expected.active || data.role !== expected.role ||
        data.preferredLanguage !== expected.preferredLanguage ||
        data.topicSync?.revision !== expected.topicSync?.revision))) return "changed";
    if (!validDeviceToken(data.fcmToken) || hashToken(data.fcmToken) !== ref.id) return "malformed";
    if (matches(data)) return "synced";
    if (data.topicSync?.until > Date.now()) return "busy";
    if (expected && data.active) {
      // The dry-run/scan snapshot can be older than a role or locale change.
      const user = db.collection("users").doc(data.userId);
      const [profile, role] = await Promise.all([
        tx.get(user), tx.get(user.collection("roles").doc(data.role)),
      ]);
      if (!role.exists || deviceLanguage(profile.data()?.language) !== fallback) return "changed";
    }
    const sync = pendingTopics(data);
    // Expired workers may have made partial changes.
    if (data.topicSync?.owner) sync.possible = [...languages];
    sync.owner = crypto.randomUUID();
    sync.until = Date.now() + 120000;
    if (fallback && !deviceLanguage(data.preferredLanguage)) {
      data.preferredLanguage = fallback;
      tx.update(ref, { topicSync: sync, preferredLanguage: fallback });
    } else {
      tx.update(ref, { topicSync: sync });
    }
    const topics = desired(data);
    const remove = data.active
      ? languages.filter(t => sync.possible.includes(t) && !topics.includes(t))
      : ["all_users", ...languages];
    return { ref, sync, topics, remove, token: data.fcmToken };
  });
}

async function finish(db, item) {
  return db.runTransaction(async tx => {
    const data = (await tx.get(item.ref)).data();
    if (!data) return "changed";
    const current = data.topicSync;
    if (current?.owner !== item.sync.owner) return "busy";
    const changed = current.revision !== item.sync.revision ||
      desired(data).join() !== item.topics.join();
    const sync = { ...current, owner: null, until: 0 };
    const patch = { topicSync: sync };
    if (!changed && item.result === "invalid") {
      patch.active = false;
      patch.invalidatedAt = patch.updatedAt = FieldValue.serverTimestamp();
      sync.pending = false;
      sync.possible = [];
    } else if (!changed && !item.result) {
      sync.pending = false;
      sync.possible = item.topics;
    } else {
      sync.pending = true;
      sync.possible = [...new Set([...sync.possible, ...item.topics])];
    }
    tx.update(item.ref, patch);
    return changed ? "changed" : item.result || "success";
  });
}

// Admin SDK returns per-token errors by position, even for a successful RPC.
async function applyBatch(messaging, method, topic, items, wait) {
  let remaining = items;
  function reportAuthFailure() {
    // Firebase's raw error includes registration tokens and diagnostic links.
    console.error("[PushNotifications] FCM authorization failed for %s. Check the backend service account's topic subscription permissions.", method);
  }
  for (let attempt = 0; remaining.length && attempt < 3; attempt++) {
    if (attempt) await wait(250 * 2 ** (attempt - 1));
    let errors;
    try {
      const response = await messaging[method](remaining.map(i => i.token), topic);
      errors = new Map(response.errors.map(e => [e.index, e.error.code]));
      if (response.successCount + errors.size !== remaining.length ||
          [...errors.keys()].some(i => !Number.isInteger(i) || i < 0 || i >= remaining.length)) {
        throw new Error("Incomplete topic response");
      }
    } catch (error) {
      if (error.code === "messaging/authentication-error") {
        reportAuthFailure();
        break;
      }
      // A batch-level error cannot establish which individual token is invalid.
      if (remaining.length === 1 && isInvalidFcmTokenError(error.code)) {
        remaining[0].result = "invalid";
        return;
      }
      continue;
    }
    if ([...errors.values()].includes("messaging/authentication-error")) reportAuthFailure();
    remaining = remaining.filter((item, i) => {
      if (!errors.has(i)) return false;
      if (errors.get(i) === "messaging/authentication-error") {
        item.result = "failed";
        return false;
      }
      if (isInvalidFcmTokenError(errors.get(i))) {
        item.result = "invalid";
        return false;
      }
      return true;
    });
  }
  for (const item of remaining) item.result = "failed";
}

// Bound parallel Firestore transactions. Never make an FCM call inside one.
async function bounded(items, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += 10) {
    out.push(...await Promise.all(items.slice(i, i + 10).map(async item => {
      try { return await fn(item); } catch { return "failed"; }
    })));
  }
  return out;
}

async function syncTopics({ db, messaging, entries, wait = sleep }, repair = true) {
  if (entries.length > 500) throw new RangeError("Topic page too large");
  const claims = await bounded(entries, e => claim(db, e));
  const items = claims.filter(c => typeof c === "object");
  for (const [method, key] of [["unsubscribeFromTopic", "remove"], ["subscribeToTopic", "topics"]]) {
    for (const topic of ["all_users", ...languages]) {
      const group = items.filter(i => !i.result && i[key].includes(topic));
      if (group.length) await applyBatch(messaging, method, topic, group, wait);
    }
  }
  const results = await bounded(claims, item => typeof item === "string" ? item : finish(db, item));
  // A logout or locale switch may have landed during a remote call. The newer
  // request saw our lease. Reconcile its latest state once before releasing it
  // to normal client retries, never retrying an obsolete snapshot.
  const superseded = claims.filter((item, index) =>
    typeof item === "object" && results[index] === "changed");
  if (repair && superseded.length) {
    await syncTopics({ db, messaging, entries: superseded.map(({ ref }) => ({ ref })), wait }, false);
  }
  return results;
}

module.exports = {
  TOKEN_COLLECTION, SUPPORTED_ROLES, SUPPORTED_LANGUAGES, hashToken, deviceLanguage,
  validDeviceToken, isInvalidFcmTokenError, syncTopics, pendingTopics, matches, bounded,
};
