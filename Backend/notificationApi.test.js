"use strict";

// Unit tests never load the local service account or production project settings.
process.env.FIREBASE_PROJECT_ID = "demo-iherd-unit";
process.env.FIREBASE_ENV_LABEL = "TEST";
delete process.env.ALLOW_SCHEDULER_ON_PROD;
const test = require("node:test");
const assert = require("node:assert/strict");
const { Timestamp } = require("firebase-admin/firestore");
const { startCampaignScheduler, shouldStartCampaignScheduler } = require("./campaignScheduler");
const {
  registrationStats,
  reportRegistrationStats,
  normalizeAudience,
  normalizeTranslations,
  getLocalizedCopy,
  hashToken,
  isInvalidFcmTokenError,
  classifySendResult,
  isAdminIdentity,
  canManageNotifications,
  createNotificationApi,
  normalizeTopic,
  normalizeCampaignLanguage,
  resolveCampaignTopic,
  normalizeCampaignData,
  normalizeCampaignImageUrl,
  isPublicIpAddress,
  downloadCampaignImage,
  isFirebaseStorageDownloadUrl,
  normalizeCampaignInput,
  campaignStatusLabel,
  createCampaignFcmMessage,
  deliverCampaign,
  isProductionFirebaseProject,
  serializeCampaign,
  needsProductionSendConfirmation,
  createCampaigns,
  createNotification,
  beginImmediateSend,
  deliverNotification,
  duplicateCampaign,
  deleteCampaign,
  cancelCampaign,
  runDueCampaigns,
  runLocalNotificationScheduler,
  isLocalDevBypassRequest,
} = require("./notificationApi");

function makeMockFirestore(seed = {}) {
  const records = new Map(Object.entries(seed));
  let nextId = 0;
  let transactionTail = Promise.resolve();

  const makeSnapshot = (id, ref) => ({
    id,
    ref,
    exists: records.has(id),
    data: () => records.get(id),
  });
  const compareValue = (left, right) => {
    const toMillis = (value) => typeof value?.toMillis === "function"
      ? value.toMillis()
      : value instanceof Date ? value.getTime() : value;
    return toMillis(left) - toMillis(right);
  };
  const makeRef = (id) => ({
    id,
    get: async () => makeSnapshot(id, makeRef(id)),
    create: async (data) => {
      if (records.has(id)) throw Object.assign(new Error("already exists"), { code: 6 });
      records.set(id, data);
    },
    update: async (data) => {
      records.set(id, { ...(records.get(id) || {}), ...data });
    },
    delete: async () => records.delete(id),
    set: async (data) => records.set(id, data),
    collection: (name) => ({
      doc: (key) => makeRef([id, name, key].join("/")),
      orderBy() { return this; },
      get: async () => ({ docs: [], empty: true, size: 0 }),
    }),
  });
  const makeQuery = () => {
    const conditions = [];
    let order = null;
    let maximum = Infinity;
    const query = {
      where(field, operator, value) {
        conditions.push({ field, operator, value });
        return query;
      },
      orderBy(field, direction = "asc") {
        order = { field, direction };
        return query;
      },
      limit(value) {
        maximum = value;
        return query;
      },
      get: async () => {
        let matches = [...records.entries()].filter(([, data]) =>
          conditions.every(({ field, operator, value }) => {
            const comparison = compareValue(data[field], value);
            if (operator === "==") return data[field] === value;
            if (operator === "<=") return comparison <= 0;
            if (operator === ">=") return comparison >= 0;
            return false;
          }),
        );
        if (order) {
          matches.sort((left, right) => {
            const comparison = compareValue(left[1][order.field], right[1][order.field]);
            return order.direction === "desc" ? -comparison : comparison;
          });
        }
        matches = matches.slice(0, maximum);
        const docs = matches.map(([id]) => makeSnapshot(id, makeRef(id)));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
    return query;
  };
  const db = {
    collection: () => ({
      doc: (id) => makeRef(id || `mock-${++nextId}`),
      where: (...args) => makeQuery().where(...args),
    }),
    batch: () => {
      const operations = [];
      return {
        create: (ref, data) => operations.push(() => ref.create(data)),
        update: (ref, data) => operations.push(() => ref.update(data)),
        delete: (ref) => operations.push(() => ref.delete()),
        commit: async () => Promise.all(operations.map((operation) => operation())),
      };
    },
    runTransaction: async (callback) => {
      let release;
      const previous = transactionTail;
      transactionTail = new Promise((resolve) => { release = resolve; });
      await previous;
      const operations = [];
      const transaction = {
        set: (ref, data) => operations.push(() => ref.set(data)),
        get: async (refOrQuery) => {
          if (typeof refOrQuery.get === "function") return refOrQuery.get();
          return refOrQuery;
        },
        create: (ref, data) => operations.push(() => ref.create(data)),
        update: (ref, data) => operations.push(() => ref.update(data)),
        delete: (ref) => operations.push(() => ref.delete()),
      };
      try {
        const result = await callback(transaction);
        for (const operation of operations) await operation();
        return result;
      } finally {
        release();
      }
    },
    records,
  };
  return db;
}

function draftInput(overrides = {}) {
  return {
    action: "draft",
    title: "Draft title",
    message: "",
    targetType: "topic",
    topic: "",
    language: "en",
    channelId: "",
    customData: [],
    ...overrides,
  };
}

const quietLogger = { info() {}, error() {} };

function mockRoutes(options) {
  const routes = new Map();
  createNotificationApi({
    get() {}, delete() {},
    post: (path, ...handlers) => routes.set(path, handlers),
  }, options);
  return async (path, body, bearer) => {
    const handlers = routes.get(path);
    const req = { body, headers: { authorization: bearer && "Bearer " + bearer } };
    const res = {
      code: 200,
      status(code) { this.code = code; return this; },
      json(payload) { return { code: this.code, ...payload }; },
    };
    return handlers[0](req, res, () => handlers[1](req, res));
  };
}

const { backfill } = require("./backfillDeviceTopics");

function mockTopics() {
  const calls = [];
  const members = new Map();
  const mock = { calls, members, sends: 0, send() { mock.sends++; throw new Error("No sends"); } };
  for (const method of ["subscribeToTopic", "unsubscribeFromTopic"]) {
    mock[method] = async (tokens, topic) => {
      calls.push({ method, tokens, topic });
      const errors = [];
      for (const [index, token] of tokens.entries()) {
        const code = mock.fail?.(topic, token);
        if (code) { errors.push({ index, error: { code } }); continue; }
        if (!members.has(token)) members.set(token, new Set());
        members.get(token)[method === "subscribeToTopic" ? "add" : "delete"](topic);
      }
      return { successCount: tokens.length - errors.length, failureCount: errors.length, errors };
    };
  }
  return mock;
}

test("registration enrolls once, changes language in order and unregisters all topics", async () => {
  const { db, token, post, messaging: m } = mobileFixture();
  assert.ok((await post("a")).registered);
  assert.ok((await post("a")).registered);
  assert.equal(m.calls.length, 2);
  assert.deepEqual([...m.members.get(token)], ["all_users", "all_users_ta"]);
  db.records.set("a", { language: "mr" });
  assert.ok((await post("a", { preferredLanguage: "mr" })).registered);
  assert.equal(m.calls[2].method, "unsubscribeFromTopic");
  assert.equal(m.calls[2].topic, "all_users_ta");
  assert.deepEqual([...m.members.get(token)], ["all_users", "all_users_mr"]);
  assert.ok((await post("a", {}, "unregister")).unregistered);
  assert.equal(m.members.get(token).size, 0);
  const count = m.calls.length;
  await post("a", {}, "unregister");
  assert.equal(m.calls.length, count);
});

test("refresh removes prior memberships, failed cleanup is retried even after retirement", async () => {
  const { db, token, post, messaging: m } = mobileFixture();
  await post("a");
  const next = { token: token + "2", previousToken: token };
  m.fail = (_, t) => t === token ? "messaging/internal-error" : null;
  assert.equal((await post("a", next)).code, "TOPIC_SYNC_PENDING");
  assert.equal(db.records.get(hashToken(token)).topicSync.pending, true);
  m.fail = null;
  assert.ok((await post("a", next)).registered);
  assert.equal(m.members.get(token).size, 0);
  assert.equal(m.members.get(next.token).size, 2);
});

test("permanent FCM rejection retires only the invalid device", async () => {
  const { db, token, post, messaging: m } = mobileFixture();
  m.fail = () => "messaging/registration-token-not-registered";
  assert.equal((await post("a")).code, "DEVICE_TOKEN_EXPIRED");
  assert.equal(db.records.get(hashToken(token)).active, false);
  assert.equal(m.calls.length, 1);
});

test("topic permission failures stay pending without logging tokens or retrying the batch", async (t) => {
  const { post, messaging, token } = mobileFixture();
  const log = t.mock.method(console, "error", () => {});
  const original = messaging.subscribeToTopic;
  let attempts = 0;
  messaging.subscribeToTopic = async () => {
    attempts++;
    return { successCount: 0, errors: [
      { index: 0, error: { code: "messaging/authentication-error", message: "Denied " + token } },
    ] };
  };
  assert.equal((await post("a")).code, "TOPIC_SYNC_PENDING");
  assert.equal(attempts, 1);
  const output = JSON.stringify(log.mock.calls.map(call => call.arguments));
  assert.match(output, /authorization failed/);
  assert.ok(!output.includes(token));
  messaging.subscribeToTopic = original;
  assert.ok((await post("a")).registered);
});

test("network failure never confirms registration and can be retried", async () => {
  const { post, messaging: m } = mobileFixture();
  const original = m.subscribeToTopic;
  let attempts = 0;
  m.subscribeToTopic = async () => { attempts++; throw new Error("offline"); };
  assert.equal((await post("a")).code, "TOPIC_SYNC_PENDING");
  assert.equal(attempts, 3);
  m.subscribeToTopic = original;
  assert.ok((await post("a")).registered);
});

function legacyTokens() {
  const { db, token, messaging } = mobileFixture();
  const aliases = new Set();
  const add = (suffix, fields = {}, alias) => {
    const fcmToken = token + suffix;
    const id = alias || hashToken(fcmToken);
    aliases.add(id);
    db.records.set(id, { userId: "a", active: true, role: "farmer", fcmToken,
      preferredLanguage: "ta-IN", ...fields });
    return fcmToken;
  };
  const collection = db.collection;
  db.collection = name => {
    const base = collection(name);
    if (name !== "notification_device_tokens") return base;
    return { ...base, orderBy() {
      let after = "", size;
      return {
        startAfter(doc) { after = doc.id; return this; },
        limit(n) { size = n; return this; },
        async get() {
          const ids = [...aliases].sort().filter(id => id > after).slice(0, size);
          const docs = await Promise.all(ids.map(id => base.doc(id).get()));
          return { docs, size: docs.length, empty: !docs.length };
        },
      };
    } };
  };
  return { db, messaging, add, wait: async () => {} };
}

test("default dry run reads paginated tokens without writes, subscriptions or sends", async () => {
  const fixture = legacyTokens();
  fixture.add("1");
  fixture.add("1", {}, "alias");
  fixture.add("2", { active: false });
  fixture.add("3", { fcmToken: "short" });
  fixture.add("4", { role: "seller" });
  fixture.add("5", { preferredLanguage: "en" });
  const before = structuredClone([...fixture.db.records]);
  const result = await backfill({ ...fixture, pageSize: 2 });
  assert.equal(result.pages, 3);
  assert.equal(result.eligible, 1);
  assert.equal(result.skipped, 5);
  assert.equal(result.reasons.noncanonical, 1);
  assert.deepEqual([...fixture.db.records], before);
  assert.equal(fixture.messaging.calls.length + fixture.messaging.sends, 0);
});

test("backfill batches seven languages, ignores aliases, resumes and never sends", async () => {
  const fixture = legacyTokens();
  const { db, messaging: m, add } = fixture;
  const languages = ["en","ta","hi","id","kn","pa","mr"];
  db.records.set("a", {});
  const tokens = languages.map(code => add(code, { preferredLanguage: code }));
  add("ta", {}, "duplicate");
  const before = db.records.size;
  const options = { ...fixture, dryRun: false, pageSize: 4 };
  const first = await backfill(options);
  assert.equal(first.succeeded, 7);
  assert.equal(first.skipped, 1);
  assert.ok(m.calls.some(call => call.tokens.length === 4));
  tokens.forEach((t, i) => assert.deepEqual([...m.members.get(t)], ["all_users", "all_users_" + languages[i]]));
  const count = m.calls.length;
  const second = await backfill(options);
  assert.equal(second.skipped, 8);
  assert.equal(m.calls.length, count);
  assert.equal(m.sends, 0);
  assert.equal(db.records.size, before);
});

test("backfill retries only failed indices, skips invalid tokens and recovers pending work", async () => {
  const fixture = legacyTokens();
  const { db, messaging: m, add } = fixture;
  const expired = add("bad");
  const failed = add("retry");
  const good = add("ok", { preferredLanguage: null });
  m.fail = (_, t) => t === expired ? "messaging/invalid-registration-token"
    : t === failed ? "messaging/internal-error" : null;
  const options = { ...fixture, dryRun: false };
  const first = await backfill(options);
  assert.equal(first.succeeded, 1);
  assert.equal(first.failed, 2);
  assert.equal(first.reasons.invalid, 1);
  assert.equal(db.records.get(hashToken(expired)).active, false);
  assert.deepEqual(m.calls[1].tokens, [failed]);
  assert.ok(m.members.get(good).has("all_users_ta"));
  m.fail = null;
  const second = await backfill(options);
  assert.equal(second.succeeded, 1);
  assert.equal(second.skipped, 2);
  assert.equal(m.sends, 0);
});

test("logout racing an in-flight backfill cannot leave the device enrolled", async () => {
  const { db, messaging, add, wait } = legacyTokens();
  const device = add("race");
  const request = mockRoutes({ mobileDependencies: {
    db, messaging, wait, auth: { verifyIdToken: async () => ({ uid: "a" }) },
  } });
  const original = messaging.subscribeToTopic;
  let raced = false;
  messaging.subscribeToTopic = async (...args) => {
    if (!raced) {
      raced = true;
      const result = await request("/api/mobile/notification-tokens/unregister", { token: device }, "a");
      assert.equal(result.code, "TOPIC_SYNC_PENDING");
    }
    return original(...args);
  };
  const stats = await backfill({ db, messaging, dryRun: false, wait });
  assert.equal(stats.reasons.changed, 1);
  assert.equal(db.records.get(hashToken(device)).active, false);
  assert.equal(db.records.get(hashToken(device)).topicSync.pending, false);
  assert.equal(messaging.members.get(device).size, 0);
});

test("failed old-language removal blocks the new language until retry", async () => {
  const { db, token, post, messaging: m } = mobileFixture();
  await post("a");
  db.records.set("a", { language: "hi" });
  m.fail = topic => topic === "all_users_ta" ? "messaging/internal-error" : null;
  assert.equal((await post("a", { preferredLanguage: "hi" })).code, "TOPIC_SYNC_PENDING");
  assert.equal(m.members.get(token).has("all_users_hi"), false);
  m.fail = null;
  assert.ok((await post("a", { preferredLanguage: "hi" })).registered);
  assert.deepEqual([...m.members.get(token)], ["all_users", "all_users_hi"]);
});

test("legacy missing locale uses trusted profile or global-only membership", async () => {
  const { db, token, post, messaging: m } = mobileFixture();
  await post("a", { preferredLanguage: undefined });
  assert.ok(m.members.get(token).has("all_users_ta"));
  db.records.set("a", {});
  await post("a", { preferredLanguage: "und" });
  assert.deepEqual([...m.members.get(token)], ["all_users"]);
});

function mobileFixture() {
  const db = makeMockFirestore({
    a: { language: "ta" }, b: { language: "kn" },
    "a/roles/farmer": {}, "a/roles/veterinarian": {}, "b/roles/seller": {},
  });
  const auth = { async verifyIdToken(uid, checkRevoked) {
    assert.equal(checkRevoked, true);
    if (uid === "invalid") throw new Error("bad session");
    return { uid, firebase: { sign_in_provider: uid === "guest" ? "anonymous" : "phone" } };
  } };
  const messaging = mockTopics();
  const request = mockRoutes({ mobileDependencies: { db, auth, messaging, wait: async () => {} } });
  const token = "fixture-device-A-00000001";
  const post = (session, data = {}, action = "register") =>
    request("/api/mobile/notification-tokens/" + action,
      { token, uid: "spoofed", role: "farmer", preferredLanguage: "ta", ...data }, session);
  return { db, token, post, messaging };
}

test("mobile auth rejects missing, revoked and guest credentials and malformed inputs", async () => {
  const { post } = mobileFixture();
  for (const session of [undefined, "invalid", "guest"]) {
    assert.equal((await post(session)).code, session === "invalid" ? "INVALID_TOKEN" : "AUTH_REQUIRED");
  }
  for (const invalid of [{ token: "short" }, { previousToken: "bad" }, { role: "admin" },
    { preferredLanguage: "zz" }, { preferredLanguage: "" }]) {
    assert.equal((await post("a", invalid)).success, false);
  }
  assert.equal((await post("a", { role: "seller" })).code, "ROLE_NOT_AUTHORIZED");
  assert.equal((await post("a", { preferredLanguage: "hi" })).code, "LANGUAGE_MISMATCH");
});

test("upsert uses verified owner, refresh retires only own token, logout is owner-bound", async () => {
  const { db, token, post } = mobileFixture();
  const read = (value) => db.records.get(hashToken(value));
  assert.ok((await post("a")).registered);
  const created = read(token).createdAt;
  assert.ok((await post("a", { role: "veterinarian" })).registered);
  assert.equal(read(token).userId, "a");
  assert.equal(read(token).role, "veterinarian");
  assert.equal(read(token).createdAt, created);
  assert.equal(db.records.size, 6);
  const seller = { role: "seller", preferredLanguage: "kn-IN" };
  assert.equal((await post("b", seller)).code, "TOKEN_ALREADY_REGISTERED");
  assert.equal((await post("b", {}, "unregister")).code, "TOKEN_OWNER_MISMATCH");
  const other = "fixture-device-B-00000002";
  assert.ok((await post("b", { ...seller, token: other, previousToken: token })).registered);
  assert.equal(read(token).active, true);
  const rotated = "fixture-device-A-00000003";
  assert.ok((await post("a", { token: rotated, previousToken: token })).registered);
  assert.equal(read(token).active, false);
  assert.equal(read(rotated).active, true);
  assert.ok((await post("a", { token: rotated }, "unregister")).unregistered);
  assert.equal(read(rotated).active, false);
  assert.ok((await post("b", { ...seller, token: rotated })).registered);
  assert.equal(read(rotated).userId, "b");
  assert.equal(read(rotated).preferredLanguage, "kn");
  assert.equal((await post("a", { token: rotated }, "unregister")).code, "TOKEN_OWNER_MISMATCH");
  assert.equal(read(rotated).active, true);
});

test("reports follow profile changes and retain device language for missing profiles", async () => {
  let language = "en";
  const db = {
    collection: name => ({ doc: id => name + "/" + id }),
    async getAll(...args) {
      assert.deepEqual(args, ["users/a", "users/b", { fieldMask: ["language"] }]);
      return [{ id: "a", data: () => ({ language }) }, { id: "b", data: () => undefined }];
    },
  };
  const docs = ["a", "a", "b"].map((userId, i) => ({
    data: () => ({ active: true, role: "farmer", userId, preferredLanguage: "en",
      fcmToken: "fixture-device-000000000" + i }),
  }));
  assert.equal((await reportRegistrationStats(db, docs)).byLanguage.en, 3);
  language = "hi-IN";
  const stats = await reportRegistrationStats(db, docs);
  assert.equal(stats.byLanguage.hi, 2);
  assert.equal(stats.byLanguage.en, 1);
  assert.equal(stats.registeredAccounts, 2);
  language = "und";
  assert.equal((await reportRegistrationStats(db, docs)).byLanguage.en, 3);
});

test("registration stats count distinct active tokens, never subscribers or identifiers", () => {
  const docs = ["en","hi","ta","id","kn","pa","mr","xx"].map((preferredLanguage,i) => {
    const row = { active: true, role: ["farmer","seller","veterinarian"][i%3],
      preferredLanguage, userId: "private-user", fcmToken: "fixture-device-000000000" + i };
    return { id: hashToken(row.fcmToken), data: () => row };
  });
  const stats = registrationStats([...docs, { ...docs[0], id: "duplicate" },
    { data: () => ({ ...docs[0].data(), active: false, fcmToken: "inactive-device-00000000" }) }]);
  assert.equal(stats.active, 8);
  assert.equal(stats.registeredAccounts, 1);
  assert.deepEqual(stats.byRole, { farmer: 3, seller: 3, veterinarian: 2 });
  assert.deepEqual(stats.byLanguage, { en:1, ta:1, hi:1, kn:1, id:1, pa:1, mr:1, und:1 });
  assert.doesNotMatch(JSON.stringify(stats), /private-user|fixture-device/);
  const old = serializeCampaign("qa", { campaignType:"console", estimatedAudience:30, sendsCount:30 });
  assert.equal(old.estimatedAudience, null);
  assert.equal(old.sendsCount, null);
});

test("explicit segment selection and seven distinct language variants", () => {
  const payload = { action:"publish", targetType:"segment", confirmedProductionSend:true,
    title:"Fixture", message:"Body" };
  assert.throws(() => normalizeCampaignInput(payload), { code:"INVALID_LANGUAGE" });
  const variants = ["en","hi","ta","id","kn","pa","mr"].map(language =>
    ({language,title:"Fixture",message:"Body"}));
  const parsed = normalizeCampaignInput({...payload,createLanguageCopies:true,variants});
  assert.deepEqual(parsed.variants.map(v=>v.targetTopic),variants.map(v=>"all_users_"+v.language));
  assert.throws(() => normalizeCampaignInput({...payload,createLanguageCopies:true,
    variants:[...variants,variants[0]]}),{code:"INVALID_VARIANTS"});
});

test("legacy partial, interrupted and ambiguous deliveries cannot replay accepted batches", async t => {
  const saved = process.env;
  t.after(() => { process.env = saved; });
  process.env = { ...saved, FIREBASE_PROJECT_ID:"demo-iherd-unit", NOTIFICATION_SCHEDULER_SECRET:"fixture" };
  for (const mode of ["partial","exception","ambiguous","expired","preflight"]) {
    const due = Timestamp.fromMillis(Date.now()-1000);
    const db = makeMockFirestore({ legacy: {
      status:mode==="expired"?"Processing":"Scheduled", leaseExpiresAt:due,
      audience:{all:false,roles:["farmer"]}, confirmedProductionSend:true, nextAttemptAt:due,
      translations:{en:{title:"Fixture",message:"Body"}},
    }});
    let sends=0;
    const request = mockRoutes({schedulerDependencies:{db,logger:quietLogger,
      listActiveTokens:async()=>{
        if(mode==="preflight") throw new Error("offline");
        return ["en","hi"].map(preferredLanguage=>({role:"farmer",preferredLanguage,fcmToken:"mock"}));
      },
      messaging:{sendEachForMulticast:async()=>{
        sends++;
        if(sends===1) return {responses:[{success:true,messageId:"fixture-id"}]};
        if(mode==="exception") throw new Error("timeout");
        return {responses:[{success:false,error:{code:mode==="partial"?"messaging/invalid-argument":"messaging/unknown-error"}}]};
      }},
    }});
    const invoke = () => request("/api/internal/push-notifications/run-due", {}, "fixture");
    await invoke();await invoke();
    const result=db.records.get("legacy");
    if(mode==="preflight"){
      assert.equal(sends,0);assert.equal(result.status,"Scheduled");
      assert.ok(result.nextAttemptAt.toMillis()>Date.now());
    }else{
      assert.equal(result.status,mode==="partial"?"Partially Failed":"unconfirmed");
      assert.equal(sends,mode==="expired"?0:2);
      if(sends)assert.equal(result.acceptedCount,1);
    }
  }
});


test("topic publishing requires a fresh boolean confirmation", () => {
  for (const confirmedProductionSend of [undefined, false, "true"]) {
    assert.throws(() => normalizeCampaignInput(draftInput({
      action: "publish", message: "Test", topic: "qa_only", confirmedProductionSend,
    })), { code: "PRODUCTION_CONFIRMATION_REQUIRED" });
  }
});

test("an old unconfirmed schedule is neither dispatched nor failed", async () => {
  const db = makeMockFirestore({ held: {
    campaignType: "console", targetTopic: "qa_only", status: "scheduled",
    scheduledAt: Timestamp.fromMillis(1000), updatedAt: Timestamp.fromMillis(1000),
  } });
  let attempts = 0;
  const result = await runDueCampaigns(50, {
    db, now: Timestamp.fromMillis(100000000), logger: quietLogger,
    deliverCampaign: async () => { attempts++; },
  });
  assert.equal(result.found, 1);
  assert.equal(attempts, 0);
  assert.equal(db.records.get("held").status, "scheduled");
});

test("topic receipts distinguish acceptance, rejection and uncertainty without replay", async () => {
  for (const status of ["sent", "failed", "unconfirmed"]) {
    let attempts = 0;
    let writes = 0;
    let saved;
    const dependencies = {
      db: { collection: () => ({ doc: () => ({ update: async (receipt) => {
        if (++writes === 1) throw new Error("transient write error");
        saved = receipt;
      } }) }) },
      messaging: { send: async (message) => {
        attempts++;
        assert.equal(message.topic, "qa_only");
        if (status === "sent") return "mock-id";
        if (status === "failed") throw Object.assign(new Error("invalid"), {
          code: "messaging/invalid-argument",
        });
        throw new Error("timeout");
      } },
    };
    const data = { targetTopic: "qa_only", title: "Test", message: "Body" };
    await assert.rejects(deliverCampaign("qa", data, dependencies), { code: "CONFIRMATION_REQUIRED" });
    await deliverCampaign("qa", { ...data, confirmedProductionSend: true }, dependencies);
    assert.equal(attempts, 1);
    assert.equal(writes, 2);
    assert.equal(saved.status, status);
    assert.equal(saved.fcmMessageId, status === "sent" ? "mock-id" : null);
    assert.equal(saved.estimatedAudience, null);
    assert.equal(saved.sendsCount, null);
    assert.match(saved.analyticsLabel, /^ih_[a-f0-9]{20}$/);
  }
});

test("normalizes selected notification roles and removes duplicates", () => {
  assert.deepEqual(
    normalizeAudience({ all: false, roles: ["farmer", "vet", "farmer"] }),
    { all: false, roles: ["farmer", "veterinarian"] },
  );
});

test("treats All users as all eligible roles", () => {
  assert.deepEqual(normalizeAudience({ all: true, roles: [] }), {
    all: true,
    roles: [],
  });
});

test("rejects empty, mixed, and unsupported notification audiences", () => {
  assert.throws(() => normalizeAudience({ all: false, roles: [] }), {
    code: "INVALID_AUDIENCE",
  });
  assert.throws(() => normalizeAudience({ all: true, roles: ["farmer"] }), {
    code: "INVALID_AUDIENCE",
  });
  assert.throws(() => normalizeAudience({ all: false, roles: ["buyer"] }), {
    code: "INVALID_AUDIENCE",
  });
});

test("preserves complete translations and falls back to English", () => {
  const translations = normalizeTranslations(
    { ta: { title: "தலைப்பு", message: "செய்தி" } },
    "Title",
    "Message",
  );
  assert.deepEqual(getLocalizedCopy(translations, "ta"), {
    title: "தலைப்பு",
    message: "செய்தி",
  });
  assert.deepEqual(getLocalizedCopy(translations, "hi"), {
    title: "Title",
    message: "Message",
  });
  assert.deepEqual(getLocalizedCopy(translations, "kn"), {
    title: "Title",
    message: "Message",
  });
});

test("classifies accepted and failed FCM sends without claiming device delivery", () => {
  assert.equal(classifySendResult(4, 0), "Sent");
  assert.equal(classifySendResult(3, 1), "Partially Failed");
  assert.equal(classifySendResult(0, 2), "Failed");
});

test("recognizes unregistered FCM tokens and hashes token identifiers", () => {
  assert.equal(
    isInvalidFcmTokenError("messaging/registration-token-not-registered"),
    true,
  );
  assert.equal(isInvalidFcmTokenError("messaging/internal-error"), false);
  assert.match(hashToken("example-fcm-token"), /^[a-f0-9]{64}$/);
});

test("maps campaign languages to the matching all-users topic", () => {
  assert.equal(resolveCampaignTopic("segment", "en"), "all_users_en");
  assert.equal(resolveCampaignTopic("segment", "hi"), "all_users_hi");
  assert.equal(resolveCampaignTopic("segment", "ta"), "all_users_ta");
  assert.equal(resolveCampaignTopic("segment", "all"), "all_users");
  assert.equal(resolveCampaignTopic("topic", "en", "custom-group"), "custom-group");
  for (const language of ["id", "kn", "pa", "mr"]) {
    assert.equal(resolveCampaignTopic("segment", language), "all_users_" + language);
  }
  assert.throws(() => normalizeCampaignLanguage("zz"), { code: "INVALID_LANGUAGE" });
  assert.throws(() => normalizeTopic("bad topic"), { code: "INVALID_TARGET" });
});

test("rejects reserved campaign data keys but accepts destination and image_url", () => {
  assert.deepEqual(normalizeCampaignData([
    { key: "destination", value: "/dashboard" },
    { key: "image_url", value: "https://example.com/image.jpg" },
  ]), {
    destination: "/dashboard",
    image_url: "https://example.com/image.jpg",
  });
  assert.throws(
    () => normalizeCampaignData([{ key: "route", value: "/dashboard" }]),
    { code: "RESERVED_DATA_KEY" },
  );
  assert.throws(
    () => normalizeCampaignData([{ key: "notification_id", value: "override" }]),
    { code: "RESERVED_DATA_KEY" },
  );
  assert.throws(
    () => normalizeCampaignData([{ key: "destination", value: "https://example.com" }]),
    { code: "INVALID_DESTINATION" },
  );
});

test("builds a topic message with Android options and protected FCM data", () => {
  const message = createCampaignFcmMessage("campaign-1", {
    targetTopic: "all_users_ta",
    title: "வணக்கம்",
    message: "புதிய அறிவிப்பு",
    imageUrl: "https://example.com/banner.png",
    channelId: "iherd_updates",
    soundEnabled: false,
    customData: { destination: "/dashboard" },
  });
  assert.equal(message.topic, "all_users_ta");
  assert.equal(message.notification.title, "வணக்கம்");
  assert.equal(message.data.destination, "/dashboard");
  assert.equal(message.data.image_url, "https://example.com/banner.png");
  assert.equal(message.android.notification.channelId, "iherd_updates");
  assert.equal(message.android.notification.sound, undefined);
  assert.equal(Object.hasOwn(message.data, "route"), false);
});

test("identifies production from the active project or an explicit environment label", () => {
  const previous = {
    projectId: process.env.FIREBASE_PROJECT_ID,
    viteProjectId: process.env.VITE_FIREBASE_PROJECT_ID,
    label: process.env.FIREBASE_ENV_LABEL,
    viteLabel: process.env.VITE_FIREBASE_ENV_LABEL,
  };
  try {
    process.env.FIREBASE_PROJECT_ID = "iherd";
    delete process.env.VITE_FIREBASE_PROJECT_ID;
    delete process.env.FIREBASE_ENV_LABEL;
    delete process.env.VITE_FIREBASE_ENV_LABEL;
    assert.equal(isProductionFirebaseProject(), true);
    process.env.FIREBASE_PROJECT_ID = "auth-b404a";
    process.env.FIREBASE_ENV_LABEL = "PROD";
    assert.equal(isProductionFirebaseProject(), true);
    process.env.FIREBASE_ENV_LABEL = "DEV";
    assert.equal(isProductionFirebaseProject(), true);
    process.env.FIREBASE_PROJECT_ID = "demo-iherd-unit";
    assert.equal(isProductionFirebaseProject(), false);
  } finally {
    for (const [key, value] of [
      ["FIREBASE_PROJECT_ID", previous.projectId],
      ["VITE_FIREBASE_PROJECT_ID", previous.viteProjectId],
      ["FIREBASE_ENV_LABEL", previous.label],
      ["VITE_FIREBASE_ENV_LABEL", previous.viteLabel],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("requires explicit confirmation for production all-user sends", () => {
  const previousProject = process.env.FIREBASE_PROJECT_ID;
  const previousLabel = process.env.FIREBASE_ENV_LABEL;
  try {
    process.env.FIREBASE_PROJECT_ID = "iherd";
    delete process.env.FIREBASE_ENV_LABEL;
    assert.equal(needsProductionSendConfirmation({ audience: { all: true } }), true);
    assert.equal(
      needsProductionSendConfirmation({
        targetTopic: "all_users_ta",
        confirmedProductionSend: true,
      }),
      false,
    );
    assert.equal(
      needsProductionSendConfirmation({
        audience: { all: false },
        targetTopic: "farmers",
      }),
      true,
    );
    assert.equal(
      needsProductionSendConfirmation({
        audience: { all: false, roles: ["farmer"] },
      }),
      true,
    );
    assert.equal(
      needsProductionSendConfirmation({
        audience: { all: false, roles: ["farmer"] },
        confirmedProductionSend: true,
      }),
      false,
    );
    assert.equal(
      needsProductionSendConfirmation({
        audience: { all: false, roles: [] },
      }),
      false,
    );
  } finally {
    if (previousProject === undefined) delete process.env.FIREBASE_PROJECT_ID;
    else process.env.FIREBASE_PROJECT_ID = previousProject;
    if (previousLabel === undefined) delete process.env.FIREBASE_ENV_LABEL;
    else process.env.FIREBASE_ENV_LABEL = previousLabel;
  }
});

test("role-filtered legacy broadcasts require confirmation for schedule, immediate send, resend and dispatch", async (t) => {
  const saved = process.env;
  t.after(() => { process.env = saved; });
  process.env = { ...saved, FIREBASE_PROJECT_ID: "demo-iherd-unit", NOTIFICATION_SCHEDULER_SECRET: "fixture" };

  const admin = { uid: "admin-1", email: "admin@example.com" };
  const roleAudience = { all: false, roles: ["farmer"] };
  const futureIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const db = makeMockFirestore();

  await assert.rejects(
    createNotification({
      title: "Role Notice",
      message: "Body",
      audience: roleAudience,
      deliveryType: "scheduled",
      scheduledAt: futureIso,
      timeZone: "Asia/Kolkata",
      confirmedProductionSend: false,
    }, admin, db),
    { code: "PRODUCTION_CONFIRMATION_REQUIRED" },
  );
  assert.equal(db.records.size, 0);

  const scheduled = await createNotification({
    title: "Role Notice",
    message: "Body",
    audience: roleAudience,
    deliveryType: "scheduled",
    scheduledAt: futureIso,
    timeZone: "Asia/Kolkata",
    confirmedProductionSend: true,
  }, admin, db);
  assert.equal(scheduled.status, "Scheduled");
  assert.equal(db.records.get(scheduled.id).confirmedProductionSend, true);

  const draft = await createNotification({
    title: "Immediate Role",
    message: "Body",
    audience: roleAudience,
    deliveryType: "immediate",
  }, admin, db);
  assert.equal(draft.status, "Draft");

  await assert.rejects(
    beginImmediateSend(draft.id, false, db),
    { code: "PRODUCTION_CONFIRMATION_REQUIRED" },
  );
  assert.equal(db.records.get(draft.id).status, "Draft");

  await assert.rejects(
    deliverNotification(draft.id, db.records.get(draft.id), { db }),
    { code: "PRODUCTION_CONFIRMATION_REQUIRED" },
  );

  const claimedImmediate = await beginImmediateSend(draft.id, true, db);
  assert.equal(claimedImmediate.confirmedProductionSend, true);
  assert.equal(db.records.get(draft.id).status, "Processing");
  const delivered = await deliverNotification(draft.id, claimedImmediate, {
    db,
    listActiveTokens: async () => [{ role: "farmer", preferredLanguage: "en", fcmToken: "mock-token-1234567890" }],
    messaging: { sendEachForMulticast: async () => ({ responses: [{ success: true, messageId: "msg-1" }] }) },
  });
  assert.equal(delivered.status, "Sent");

  await assert.rejects(
    duplicateCampaign(draft.id, admin, true, false, db),
    { code: "PRODUCTION_CONFIRMATION_REQUIRED" },
  );
  const resent = await duplicateCampaign(draft.id, admin, true, true, db, {
    deliverNotification: async (id, data) => {
      assert.equal(data.confirmedProductionSend, true);
      await db.collection("push_notifications").doc(id).update({ status: "Sent" });
      return { status: "Sent" };
    },
  });
  assert.equal(resent.status, "Sent");

  const due = Timestamp.fromMillis(Date.now() - 1000);
  const dispatchDb = makeMockFirestore({
    unconfirmedRole: {
      status: "Scheduled",
      audience: roleAudience,
      confirmedProductionSend: false,
      nextAttemptAt: due,
      translations: { en: { title: "Held", message: "Body" } },
    },
    confirmedRole: {
      status: "Scheduled",
      audience: roleAudience,
      confirmedProductionSend: true,
      nextAttemptAt: due,
      translations: { en: { title: "Allowed", message: "Body" } },
    },
  });
  const dispatched = [];
  const request = mockRoutes({
    schedulerDependencies: {
      db: dispatchDb,
      logger: quietLogger,
      deliverNotification: async (id) => {
        dispatched.push(id);
        await dispatchDb.collection("push_notifications").doc(id).update({ status: "Sent" });
        return { status: "Sent" };
      },
    },
  });
  const res = await request("/api/internal/push-notifications/run-due", {}, "fixture");
  assert.equal(res.code, 200);
  assert.deepEqual(dispatched, ["confirmedRole"]);
  assert.equal(dispatchDb.records.get("unconfirmedRole").status, "Scheduled");
  assert.equal(dispatchDb.records.get("confirmedRole").status, "Sent");
});

test("maps stored push notification states to Messaging campaign states", () => {
  assert.equal(campaignStatusLabel("Sent"), "Completed");
  assert.equal(campaignStatusLabel("Processing"), "Sending");
  assert.equal(campaignStatusLabel("Partially Failed"), "Failed");
  assert.equal(campaignStatusLabel("Cancelled"), "Cancelled");
});

test("adapts existing push notification history into campaign rows", () => {
  const campaign = serializeCampaign("legacy-1", {
    title: "Existing campaign",
    message: "Previously sent",
    audience: { all: false, roles: ["farmer", "veterinarian"] },
    acceptedCount: 12,
    failedCount: 2,
    status: "Sent",
  });
  assert.equal(campaign.campaignType, "legacy");
  assert.equal(campaign.groupId, "legacy-1");
  assert.equal(campaign.targetType, "topic");
  assert.equal(campaign.targetTopic, "Roles: farmer, veterinarian");
  assert.equal(campaign.sendsCount, 12);
  assert.equal(campaign.failureCount, 2);
  assert.equal(campaign.language, "en");
});

test("does not accept user-editable Supabase metadata as administrator authorization", async () => {
  const previous = {
    notificationEmails: process.env.NOTIFICATION_ADMIN_EMAILS,
    adminEmails: process.env.ADMIN_EMAILS,
    viteAdminEmail: process.env.VITE_ADMIN_EMAIL,
    adminUids: process.env.NOTIFICATION_ADMIN_UIDS,
  };
  delete process.env.NOTIFICATION_ADMIN_EMAILS;
  delete process.env.ADMIN_EMAILS;
  delete process.env.VITE_ADMIN_EMAIL;
  delete process.env.NOTIFICATION_ADMIN_UIDS;

  try {
    const identity = { uid: "sender", provider: "firebase", claims: { iherdNotificationsAdmin: true } };
    const account = { uid: "sender", disabled: false, customClaims: {} };
    const auth = { getUser: async uid => { assert.equal(uid, identity.uid); return account; } };
    assert.equal(await canManageNotifications(identity, auth), false);
    account.customClaims.iherdNotificationsAdmin = "true";
    assert.equal(await canManageNotifications(identity, auth), false);
    account.customClaims.iherdNotificationsAdmin = true;
    assert.equal(await canManageNotifications({ ...identity, claims: {} }, auth), true);
    assert.equal(await canManageNotifications({ ...identity, provider: "supabase" }, auth), null);
    account.disabled = true;
    assert.equal(await canManageNotifications(identity, auth), false);
    account.disabled = false;
    await assert.rejects(canManageNotifications(identity, { getUser: async () => { throw Error("offline"); } }));
    assert.equal(
      isAdminIdentity({
        uid: "user-1",
        email: "ordinary@example.com",
        claims: { user_metadata: { role: "Super Admin" } },
      }),
      null,
    );
    assert.equal(
      isAdminIdentity({
        uid: "user-2",
        email: "admin@example.com",
        claims: { app_metadata: { roles: ["Super Admin"] } },
      }),
      true,
    );
    process.env.NOTIFICATION_ADMIN_EMAILS = "admin@example.com";
    assert.equal(await canManageNotifications(identity, auth), false);
    assert.equal(
      isAdminIdentity({
        uid: "user-3",
        email: "admin@example.com",
        claims: {},
      }),
      true,
    );
  } finally {
    for (const [key, value] of [
      ["NOTIFICATION_ADMIN_EMAILS", previous.notificationEmails],
      ["ADMIN_EMAILS", previous.adminEmails],
      ["VITE_ADMIN_EMAIL", previous.viteAdminEmail],
      ["NOTIFICATION_ADMIN_UIDS", previous.adminUids],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("mounts both history APIs behind administrator authentication without underscore aliases", async () => {
  const routes = new Map();
  const app = {
    get: (path, ...handlers) => routes.set(`GET ${path}`, handlers),
    post: (path, ...handlers) => routes.set(`POST ${path}`, handlers),
    delete: (path, ...handlers) => routes.set(`DELETE ${path}`, handlers),
  };
  createNotificationApi(app);

  const pushHistoryRoute = routes.get("GET /api/admin/push-notifications");
  const systemHistoryRoute = routes.get("GET /api/admin/notifications");
  const campaignHistoryRoute = routes.get("GET /api/campaigns");
  assert.ok(pushHistoryRoute);
  assert.ok(systemHistoryRoute);
  assert.ok(campaignHistoryRoute);
  assert.ok(routes.get("POST /api/campaigns/run-scheduler"));
  assert.ok(routes.get("POST /api/campaigns"));
  assert.ok(routes.get("POST /api/campaigns/test"));
  assert.ok(routes.get("POST /api/campaigns/:id/send"));
  assert.ok(routes.get("POST /api/campaigns/:id/duplicate"));
  assert.ok(routes.get("POST /api/campaigns/:id/cancel"));
  assert.ok(routes.get("DELETE /api/campaigns/:id"));
  assert.equal(routes.has("GET /api/admin/push_notifications"), false);

  for (const [adminMiddleware] of [pushHistoryRoute, systemHistoryRoute, campaignHistoryRoute]) {
    let statusCode = 200;
    let responseBody;
    await adminMiddleware(
      { headers: {} },
      {
        status(code) {
          statusCode = code;
          return this;
        },
        json(body) {
          responseBody = body;
          return this;
        },
      },
      () => assert.fail("Unauthenticated history request must not continue."),
    );
    assert.equal(statusCode, 401);
    assert.equal(responseBody.code, "AUTH_REQUIRED");
  }
});

test("manual scheduler route returns the result shape but is disabled in production", async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const routes = new Map();
  const app = {
    get: (path, ...handlers) => routes.set(`GET ${path}`, handlers),
    post: (path, ...handlers) => routes.set(`POST ${path}`, handlers),
    delete: (path, ...handlers) => routes.set(`DELETE ${path}`, handlers),
  };
  try {
    process.env.NODE_ENV = "production";
    createNotificationApi(app);
    const handler = routes.get("POST /api/campaigns/run-scheduler")[1];
    let statusCode = 200;
    let responseBody;
    await handler({}, {
      status(code) {
        statusCode = code;
        return this;
      },
      json(body) {
        responseBody = body;
        return this;
      },
    });

    assert.equal(statusCode, 404);
    assert.deepEqual(Object.keys(responseBody).sort(), ["errors", "failed", "found", "sent"]);
    assert.equal(responseBody.found, 0);
    assert.equal(responseBody.sent, 0);
    assert.equal(responseBody.failed, 0);
    assert.match(responseBody.errors[0], /only in development/i);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test("creates a relaxed draft and updates the same Firestore document", async () => {
  const db = makeMockFirestore();
  const admin = { uid: "admin-1", email: "admin@example.com" };
  const created = await createCampaigns(draftInput({
    customData: [{ key: "route", value: "kept in an unvalidated draft" }],
  }), admin, { db });
  const originalId = created.campaigns[0].id;
  assert.equal(created.campaigns[0].status, "draft");
  assert.equal(db.records.size, 1);
  assert.equal(db.records.get(originalId).imageUrl, null);

  const updated = await createCampaigns(draftInput({
    groupId: created.groupId,
    title: "",
    message: "Body-only draft",
    topic: "",
    customData: [{ key: "route", value: "still draft-only" }],
  }), admin, { db });

  assert.equal(updated.campaigns[0].id, originalId);
  assert.equal(updated.campaigns[0].status, "draft");
  assert.equal(updated.campaigns[0].title, "");
  assert.equal(updated.campaigns[0].message, "Body-only draft");
  assert.equal(db.records.size, 1);
  assert.throws(
    () => normalizeCampaignInput(draftInput({ title: "", message: "" })),
    { code: "DRAFT_CONTENT_REQUIRED" },
  );
});

test("accepts public HTTP and HTTPS campaign image URLs but rejects unsafe URL forms", () => {
  assert.equal(normalizeCampaignImageUrl("http://images.example.com/photo.png"), "http://images.example.com/photo.png");
  assert.equal(normalizeCampaignImageUrl("https://images.example.com/photo.png#preview"), "https://images.example.com/photo.png");
  assert.throws(() => normalizeCampaignImageUrl("file:///C:/photo.png"), { code: "INVALID_IMAGE_URL" });
  assert.throws(() => normalizeCampaignImageUrl("https://user:pass@images.example.com/photo.png"), { code: "INVALID_IMAGE_URL" });
  assert.throws(() => normalizeCampaignImageUrl("https://images.example.com:8443/photo.png"), { code: "INVALID_IMAGE_URL" });
  assert.equal(normalizeCampaignImageUrl(""), null);
});

test("recognizes globally routable addresses and rejects private or special IP ranges", () => {
  assert.equal(isPublicIpAddress("93.184.216.34"), true);
  assert.equal(isPublicIpAddress("10.0.0.1"), false);
  assert.equal(isPublicIpAddress("127.0.0.1"), false);
  assert.equal(isPublicIpAddress("169.254.10.1"), false);
  assert.equal(isPublicIpAddress("::ffff:192.168.1.5"), false);
  assert.equal(isPublicIpAddress("2001:4860:4860::8888"), true);
});

test("external image requests return the validated address in both Node lookup formats", async (t) => {
  const { EventEmitter } = require("node:events");
  const { Readable } = require("node:stream");
  const address = { address: "93.184.216.34", family: 4 };
  const png = Buffer.from("89504e470d0a1a0a00", "hex");
  const request = t.mock.method(require("node:https"), "request", (options, respond) => {
    const lookup = (all) => {
      let result;
      options.lookup(options.hostname, { all }, (...args) => { result = args; });
      return result;
    };
    assert.deepEqual(lookup(true), [null, [address]]);
    assert.deepEqual(lookup(false), [null, address.address, 4]);
    const req = new EventEmitter();
    req.end = () => respond(Object.assign(Readable.from([png]), {
      statusCode: 200, headers: { "content-type": "image/png" },
    }));
    return req;
  });
  const image = await downloadCampaignImage("https://images.example.com/banner.png", {
    lookup: async () => [address],
  });
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(image.bytes, png);
});

test("downloads only validated images from public hosts and revalidates redirects", async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const downloaded = await downloadCampaignImage("https://images.example.com/photo.png", {
    lookup,
    requestImageResponse: async (_url, address) => {
      assert.equal(address.address, "93.184.216.34");
      return {
        statusCode: 200,
        headers: { "content-type": "image/png; charset=binary" },
        body: pngBytes,
      };
    },
  });
  assert.equal(downloaded.mimeType, "image/png");
  assert.deepEqual(downloaded.bytes, pngBytes);

  await assert.rejects(
    downloadCampaignImage("https://private.example.com/photo.png", {
      lookup: async () => [{ address: "10.0.0.4", family: 4 }],
      requestImageResponse: async () => assert.fail("Private hosts must not be requested."),
    }),
    { code: "UNSAFE_IMAGE_URL" },
  );

  let redirectCount = 0;
  await assert.rejects(
    downloadCampaignImage("https://images.example.com/photo.png", {
      lookup: async (hostname) => [{
        address: hostname === "images.example.com" ? "93.184.216.34" : "192.168.1.2",
        family: 4,
      }],
      requestImageResponse: async () => {
        redirectCount += 1;
        return {
          statusCode: 302,
          headers: { location: "https://private.example.com/photo.png" },
          body: Buffer.alloc(0),
        };
      },
    }),
    { code: "UNSAFE_IMAGE_URL" },
  );
  assert.equal(redirectCount, 1);

  await assert.rejects(
    downloadCampaignImage("https://images.example.com/photo.png", {
      timeoutMs: 1,
      lookup: async () => new Promise(() => {}),
      requestImageResponse: async () => assert.fail("A timed-out lookup must not issue a request."),
    }),
    { code: "IMAGE_DOWNLOAD_TIMEOUT" },
  );

  await assert.rejects(
    downloadCampaignImage("https://images.example.com/photo.png", {
      lookup,
      requestImageResponse: async () => ({
        statusCode: 302,
        headers: { location: "http://images.example.com/insecure.png" },
        body: Buffer.alloc(0),
      }),
    }),
    { code: "IMAGE_REDIRECT_INVALID" },
  );
});

test("rejects unsupported, invalid, and oversized downloaded image bodies", async () => {
  const dependencies = {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  };
  await assert.rejects(
    downloadCampaignImage("https://images.example.com/photo.svg", {
      ...dependencies,
      requestImageResponse: async () => ({
        statusCode: 200,
        headers: { "content-type": "image/svg+xml" },
        body: Buffer.from("<svg/>"),
      }),
    }),
    { code: "UNSUPPORTED_IMAGE" },
  );
  await assert.rejects(
    downloadCampaignImage("https://images.example.com/photo.png", {
      ...dependencies,
      requestImageResponse: async () => ({
        statusCode: 200,
        headers: { "content-type": "image/png" },
        body: Buffer.from("not a PNG"),
      }),
    }),
    { code: "INVALID_IMAGE" },
  );
  await assert.rejects(
    downloadCampaignImage("https://images.example.com/photo.png", {
      ...dependencies,
      requestImageResponse: async () => ({
        statusCode: 200,
        headers: { "content-type": "image/png" },
        body: Buffer.alloc(5 * 1024 * 1024 + 1),
      }),
    }),
    { code: "IMAGE_TOO_LARGE" },
  );
});

test("uploads campaign images once and reuses the Storage URL when editing a draft", async () => {
  const db = makeMockFirestore();
  const sourceUrl = "https://images.example.com/campaign.png";
  const storedUrl = "https://firebasestorage.googleapis.com/v0/b/test-bucket/o/notification_campaigns%2Fcampaign-image.png?alt=media&token=test";
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  let downloadCount = 0;
  let uploadCount = 0;
  const dependencies = {
    db,
    bucket: { name: "test-bucket" },
    downloadImage: async () => {
      downloadCount += 1;
      return { bytes: pngBytes, mimeType: "image/png" };
    },
    uploadImage: async () => {
      uploadCount += 1;
      return storedUrl;
    },
  };
  const admin = { uid: "admin-1", email: "admin@example.com" };
  const created = await createCampaigns(draftInput({ imageUrl: sourceUrl }), admin, dependencies);
  const saved = db.records.get(created.campaigns[0].id);
  assert.equal(saved.imageUrl, storedUrl);
  assert.match(saved.imageSourceHash, /^[a-f0-9]{64}$/);
  assert.equal(Object.prototype.hasOwnProperty.call(created.campaigns[0], "imageSourceHash"), false);

  const updated = await createCampaigns(draftInput({
    groupId: created.groupId,
    imageUrl: sourceUrl,
  }), admin, dependencies);
  assert.equal(updated.campaigns[0].imageUrl, storedUrl);
  assert.equal(downloadCount, 1);
  assert.equal(uploadCount, 1);
  assert.equal(isFirebaseStorageDownloadUrl(storedUrl, "test-bucket"), true);
});

test("stores processed images for schedules and passes Storage URLs to mocked immediate delivery", async () => {
  const db = makeMockFirestore();
  const sourceUrl = "http://images.example.com/campaign.png";
  const storedUrl = "https://firebasestorage.googleapis.com/v0/b/test-bucket/o/notification_campaigns%2Fcampaign-image.png?alt=media&token=test";
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const deliveryPayloads = [];
  const dependencies = {
    db,
    bucket: { name: "test-bucket" },
    downloadImage: async () => ({ bytes: pngBytes, mimeType: "image/png" }),
    uploadImage: async () => storedUrl,
    deliverCampaign: async (_id, payload) => deliveryPayloads.push(payload),
  };
  const admin = { uid: "admin-1", email: "" };
  const scheduledAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const scheduled = await createCampaigns(draftInput({
    action: "schedule",
    confirmedProductionSend: true,
    targetType: "segment",
    language: "en",
    title: "Scheduled image",
    message: "Body",
    imageUrl: sourceUrl,
    scheduledAt,
  }), admin, dependencies);
  assert.equal(scheduled.campaigns[0].status, "scheduled");
  assert.equal(scheduled.campaigns[0].imageUrl, storedUrl);
  assert.equal(deliveryPayloads.length, 0);

  const published = await createCampaigns(draftInput({
    action: "publish",
    confirmedProductionSend: true,
    targetType: "topic",
    topic: "campaign_test_topic",
    language: "en",
    title: "Immediate image",
    message: "Body",
    imageUrl: sourceUrl,
  }), admin, dependencies);
  assert.equal(published.campaigns[0].status, "sending");
  assert.equal(published.campaigns[0].imageUrl, storedUrl);
  assert.equal(deliveryPayloads.length, 1);
  assert.equal(deliveryPayloads[0].imageUrl, storedUrl);
});

test("fails the campaign save when Storage upload fails without creating a broken draft", async () => {
  const db = makeMockFirestore();
  await assert.rejects(
    createCampaigns(draftInput({ imageUrl: "https://images.example.com/campaign.png" }), {
      uid: "admin-1",
      email: "",
    }, {
      db,
      bucket: { name: "test-bucket" },
      downloadImage: async () => ({
        bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
        mimeType: "image/png",
      }),
      uploadImage: async () => {
        throw new Error("storage unavailable");
      },
    }),
    { code: "IMAGE_UPLOAD_FAILED" },
  );
  assert.equal(db.records.size, 0);
});

test("saves all language copies as one draft campaign group", async () => {
  const db = makeMockFirestore();
  const result = await createCampaigns(draftInput({
    targetType: "segment",
    language: "all",
    createLanguageCopies: true,
    variants: [
      { language: "en", title: "English", message: "" },
      { language: "hi", title: "", message: "हिंदी" },
      { language: "ta", title: "தமிழ்", message: "" },
    ],
  }), { uid: "admin-1", email: "" }, { db });

  assert.equal(result.campaigns.length, 3);
  assert.equal(new Set(result.campaigns.map((campaign) => campaign.groupId)).size, 1);
  assert.ok(result.campaigns.every((campaign) => campaign.status === "draft"));
  assert.deepEqual(result.campaigns.map((campaign) => campaign.targetTopic), [
    "all_users_en",
    "all_users_hi",
    "all_users_ta",
  ]);
});

test("duplicates and deletes a multilingual draft as a complete campaign group", async () => {
  const db = makeMockFirestore();
  const admin = { uid: "admin-1", email: "" };
  const original = await createCampaigns(draftInput({
    targetType: "segment",
    language: "all",
    createLanguageCopies: true,
    variants: [
      { language: "en", title: "English", message: "Body" },
      { language: "hi", title: "हिंदी", message: "शरीर" },
      { language: "ta", title: "தமிழ்", message: "உரை" },
    ],
  }), admin, { db });
  const duplicate = await duplicateCampaign(
    original.campaigns[0].id,
    admin,
    false,
    false,
    db,
  );
  const duplicatedRows = [...db.records.values()].filter(
    (record) => record.groupId === duplicate.groupId,
  );

  assert.equal(duplicatedRows.length, 3);
  assert.ok(duplicatedRows.every((record) => record.status === "draft"));
  await deleteCampaign(original.campaigns[0].id, db);
  assert.equal(db.records.size, 3);
  assert.ok([...db.records.values()].every((record) => record.groupId === duplicate.groupId));
});

test("schedules an existing draft in place with a UTC Firestore timestamp", async () => {
  const db = makeMockFirestore();
  const admin = { uid: "admin-1", email: "" };
  const draft = await createCampaigns(draftInput(), admin, { db });
  const existingId = draft.campaigns[0].id;
  const expectedUtc = new Date(Math.ceil((Date.now() + 2 * 60 * 1000) / 60000) * 60000);
  const indiaWallTime = new Date(expectedUtc.getTime() + 330 * 60 * 1000);
  const scheduledLocal = [
    indiaWallTime.getUTCFullYear(),
    String(indiaWallTime.getUTCMonth() + 1).padStart(2, "0"),
    String(indiaWallTime.getUTCDate()).padStart(2, "0"),
  ].join("-") + `T${String(indiaWallTime.getUTCHours()).padStart(2, "0")}:` +
    String(indiaWallTime.getUTCMinutes()).padStart(2, "0");
  const scheduledAt = new Date(`${scheduledLocal}:00+05:30`).toISOString();
  const result = await createCampaigns({
    ...draftInput(),
    action: "schedule",
    confirmedProductionSend: true,
    groupId: draft.groupId,
    deliveryType: "scheduled",
    title: "Draft title",
    message: "Completed body",
    targetType: "segment",
    topic: undefined,
    scheduledAt,
    scheduledLocal,
    timeZone: "Asia/Kolkata",
    channelId: "iherd_updates",
  }, admin, { db });

  assert.equal(result.campaigns[0].id, existingId);
  assert.equal(result.campaigns[0].status, "scheduled");
  assert.equal(result.campaigns[0].deliveryType, "scheduled");
  assert.equal(db.records.size, 1);
  assert.ok(db.records.get(existingId).scheduledAt instanceof Timestamp);
  assert.equal(
    db.records.get(existingId).scheduledAt.toMillis(),
    expectedUtc.getTime(),
  );
  assert.equal(db.records.get(existingId).timeZone, "Asia/Kolkata");
});

test("rejects schedules less than one minute in the future", () => {
  assert.throws(() => normalizeCampaignInput({
    action: "schedule",
    confirmedProductionSend: true,
    title: "Title",
    message: "Body",
    targetType: "segment",
    language: "en",
    scheduledAt: new Date(Date.now() + 30 * 1000).toISOString(),
    channelId: "iherd_updates",
    customData: [],
  }), { code: "INVALID_SCHEDULE", status: 400 });
});

test("cancels every scheduled language document in a campaign group", async () => {
  const db = makeMockFirestore();
  const admin = { uid: "admin-1", email: "" };
  const created = await createCampaigns({
    action: "schedule",
    confirmedProductionSend: true,
    language: "all",
    targetType: "segment",
    createLanguageCopies: true,
    variants: [
      { language: "en", title: "English", message: "Body" },
      { language: "hi", title: "हिंदी", message: "शरीर" },
      { language: "ta", title: "தமிழ்", message: "உரை" },
    ],
    scheduledAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    timeZone: "Asia/Kolkata",
    channelId: "iherd_updates",
    customData: [],
  }, admin, { db });

  await cancelCampaign(created.campaigns[0].id, db);
  assert.ok([...db.records.values()].every((record) => record.status === "cancelled"));
});

test("transactional campaign claims prevent concurrent duplicate sends", async () => {
  const nowMillis = Date.now();
  const campaignId = "scheduled-1";
  const db = makeMockFirestore({
    [campaignId]: {
      campaignType: "console",
      status: "scheduled",
      scheduledAt: Timestamp.fromMillis(nowMillis - 1000),
      updatedAt: Timestamp.fromMillis(nowMillis - 1000),
      targetTopic: "development_topic",
      confirmedProductionSend: true,
      targetType: "topic",
      title: "Title",
      message: "Body",
    },
  });
  let sendCount = 0;
  const options = {
    db,
    now: Timestamp.fromMillis(nowMillis),
    logger: quietLogger,
    deliverCampaign: async (id) => {
      sendCount += 1;
      await db.collection("push_notifications").doc(id).update({
        status: "sent",
        updatedAt: Timestamp.fromMillis(nowMillis),
      });
      return { status: "sent" };
    },
  };
  const results = await Promise.all([
    runDueCampaigns(50, options),
    runDueCampaigns(50, options),
  ]);

  assert.equal(sendCount, 1);
  assert.equal(results.reduce((total, result) => total + result.sent, 0), 1);
  assert.equal(db.records.get(campaignId).status, "sent");
});

test("publish and resend retries cannot create two submissions with the same id", async () => {
  const db = makeMockFirestore();
  const admin = { uid: "admin" };
  const sent = [];
  const deliverCampaign = async id => {
    sent.push(id);
    await db.collection("push_notifications").doc(id).update({ status: "sent" });
  };
  const body = draftInput({ action: "publish", message: "Body", topic: "qa_only",
    confirmedProductionSend: true, requestId: require("node:crypto").randomUUID() });
  const create = () => createCampaigns(body, admin, { db, deliverCampaign });
  const result = await Promise.allSettled([create(), create()]);
  assert.equal(result.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(result.find(r => r.status === "rejected").reason.code, "DUPLICATE_SUBMISSION");
  assert.equal(sent.length, 1);
  const requestId = require("node:crypto").randomUUID();
  const resend = () => duplicateCampaign(sent[0], admin, true, true, db, { requestId, deliverCampaign });
  await resend();
  await assert.rejects(resend(), { code: "DUPLICATE_SUBMISSION" });
  assert.equal(sent.length, 2);
  await assert.rejects(createCampaigns({ ...body, requestId: "bad" }, admin, { db, deliverCampaign }),
    { code: "INVALID_REQUEST_ID" });
});

test("same topic language fanout is blocked on publish, schedule, resend and old queued groups", async () => {
  for (const action of ["publish", "schedule"]) {
    assert.throws(() => normalizeCampaignInput(draftInput({ action, topic: "qa_only",
      createLanguageCopies: true, confirmedProductionSend: true })), { code: "DUPLICATE_TOPIC" });
  }
  const campaign = { campaignType: "console", groupId: "group", status: "sent", targetType: "topic",
    targetTopic: "qa_only", confirmedProductionSend: true, scheduledAt: Timestamp.now() };
  const db = makeMockFirestore({ a: { ...campaign }, b: { ...campaign } });
  let calls = 0;
  const deliverCampaign = async () => { calls++; };
  await assert.rejects(duplicateCampaign("a", {uid:"admin"}, true, true, db, { deliverCampaign }),
    {code:"DUPLICATE_TOPIC"});
  for (const row of db.records.values()) row.status = "scheduled";
  const result = await runDueCampaigns(50, { db, deliverCampaign, logger: quietLogger });
  assert.equal(result.failed, 2);
  assert.equal(calls, 0);
});

function immediatePublishInput() {
  return draftInput({ action: "publish", message: "Body", topic: "qa_only", confirmedProductionSend: true });
}

test("immediate Processing claim lasts five minutes and fences stale results and errors", async () => {
  for (const mode of ["accepted", "invalid", "timeout", "lookup", "empty"]) {
    const db = makeMockFirestore({
      n: { status: "Draft", deliveryType: "immediate", audience: { all: true, roles: [] },
        translations: { en: { title: "Fixture", message: "Body" } } },
      device: { active: true },
    });
    const before = Date.now();
    const claim = await beginImmediateSend("n", true, db);
    const saved = db.records.get("n");
    assert.equal(saved.status, "Processing");
    assert.ok(claim.leaseOwner);
    assert.equal(saved.leaseOwner, claim.leaseOwner);
    const expiry = saved.leaseExpiresAt.toMillis();
    assert.ok(expiry >= before + 300000 && expiry <= Date.now() + 300000);
    const replace = () => db.records.set("n", { ...saved, leaseOwner: "replacement" });
    await assert.rejects(deliverNotification("n", claim, {
      db,
      listActiveTokens: async () => {
        if (mode === "lookup" || mode === "empty") {
          replace();
          if (mode === "lookup") throw new Error("offline");
          return [];
        }
        return [{ role: "farmer", preferredLanguage: "en", fcmToken: "fixture",
          ref: db.collection("notification_device_tokens").doc("device") }];
      },
      messaging: { sendEachForMulticast: async () => {
        replace();
        if (mode === "timeout") throw new Error("timeout");
        return { responses: [mode === "accepted" ? { success: true } :
          { success: false, error: { code: "messaging/registration-token-not-registered" } }] };
      } },
    }), { code: "STALE_LEASE" });
    assert.deepEqual(db.records.get("n"), { ...saved, leaseOwner: "replacement" });
    assert.equal(db.records.get("device").active, true);
    assert.equal(db.records.size, 2);
  }
});

test("publish and sendAgain persist independent five-minute leases before delivery", async () => {
  const db = makeMockFirestore();
  const admin = { uid: "admin" };
  const claims = [];
  const before = Date.now();
  const deliver = async (id, data) => {
    const saved = db.records.get(id);
    assert.equal(saved.status, "sending");
    assert.ok(saved.leaseOwner && saved.dispatchAttemptId);
    assert.equal(saved.leaseOwner, data.leaseOwner);
    assert.equal(saved.dispatchAttemptId, data.dispatchAttemptId);
    const expiry = saved.leaseExpiresAt.toMillis();
    assert.ok(expiry >= before + 300000 && expiry <= Date.now() + 300000);
    claims.push({ ...saved, id });
    await db.collection("push_notifications").doc(id).update({ status: "sent", leaseOwner: null, leaseExpiresAt: null });
  };
  await createCampaigns(immediatePublishInput(), admin, { db, deliverCampaign: deliver });
  await duplicateCampaign(claims[0].id, admin, true, true, db, { deliverCampaign: deliver });
  assert.equal(claims.length, 2);
  assert.notEqual(claims[0].leaseOwner, claims[1].leaseOwner);
  assert.notEqual(claims[0].dispatchAttemptId, claims[1].dispatchAttemptId);
});

test("recovery skips old sending records with a live lease until expiry", async () => {
  const now = Date.now();
  const db = makeMockFirestore({ live: {
    campaignType: "console", status: "sending", confirmedProductionSend: true,
    updatedAt: Timestamp.fromMillis(now - 600000), leaseExpiresAt: Timestamp.fromMillis(now + 60000),
    leaseOwner: "worker", dispatchAttemptId: "attempt",
  } });
  const recover = millis => runDueCampaigns(50, { db, now: Timestamp.fromMillis(millis),
    logger: quietLogger, deliverCampaign: async () => assert.fail("No replay") });
  await recover(now);
  assert.equal(db.records.get("live").status, "sending");
  assert.equal(db.records.get("live").leaseOwner, "worker");
  await recover(now + 60001);
  assert.equal(db.records.get("live").status, "unconfirmed");
});

test("publish records unconfirmed after both receipt writes fail without repeating FCM", async () => {
  const db = makeMockFirestore();
  const transaction = db.runTransaction;
  let sends = 0;
  let failures = 0;
  db.runTransaction = async callback => {
    if (sends && failures < 2) {
      failures++;
      throw new Error("receipt unavailable");
    }
    return transaction(callback);
  };
  const result = await createCampaigns(immediatePublishInput(), { uid: "admin" }, {
    db, messaging: { send: async () => { sends++; return "fixture"; } },
  });
  assert.equal(sends, 1);
  assert.equal(failures, 2);
  assert.equal(result.campaigns[0].status, "unconfirmed");
  const saved = [...db.records.values()][0];
  assert.equal(saved.status, "unconfirmed");
  assert.ok(saved.lastError && saved.completedAt);
  assert.equal(saved.leaseOwner, null);
  assert.equal(saved.leaseExpiresAt, null);
  assert.equal(saved.nextAttemptAt, null);
});

test("publish cannot mark another attempt unconfirmed", async () => {
  const db = makeMockFirestore();
  await assert.rejects(createCampaigns(immediatePublishInput(), { uid: "admin" }, {
    db, deliverCampaign: id => {
      db.records.set(id, { ...db.records.get(id), dispatchAttemptId: "replacement" });
      throw Object.assign(new Error("receipt unavailable"), { code: "RECEIPT_UNCONFIRMED" });
    },
  }), { code: "RECEIPT_UNCONFIRMED" });
  const saved = [...db.records.values()][0];
  assert.equal(saved.status, "sending");
  assert.equal(saved.dispatchAttemptId, "replacement");
});

test("late campaign receipt cannot overwrite another dispatch attempt", async () => {
  const data = { status: "sending", title: "Test", message: "Body", confirmedProductionSend: true,
    targetTopic: "qa_only", dispatchAttemptId: "first", leaseOwner: "worker" };
  const db = makeMockFirestore({ late: { ...data } });
  let calls = 0;
  await assert.rejects(deliverCampaign("late", data, {db, messaging: {send: async () => {
    calls++;
    db.records.get("late").dispatchAttemptId = "second";
    return "fixture";
  }}}), {code:"RECEIPT_UNCONFIRMED"});
  assert.equal(calls, 1);
  assert.equal(db.records.get("late").status, "sending");
});

test("campaign send failures are persisted as failed instead of remaining sending", async () => {
  const nowMillis = Date.now();
  const campaignId = "send-fails";
  const db = makeMockFirestore({
    [campaignId]: {
      campaignType: "console",
      status: "scheduled",
      scheduledAt: Timestamp.fromMillis(nowMillis - 1000),
      updatedAt: Timestamp.fromMillis(nowMillis - 1000),
      targetTopic: "development_topic",
      confirmedProductionSend: true,
    },
  });
  const result = await runDueCampaigns(50, {
    db,
    now: Timestamp.fromMillis(nowMillis),
    logger: quietLogger,
    deliverCampaign: async () => {
      throw new Error("mocked FCM unavailable");
    },
  });

  assert.equal(result.failed, 1);
  assert.equal(db.records.get(campaignId).status, "failed");
  assert.equal(db.records.get(campaignId).errorMessage, "mocked FCM unavailable");
});

test("claim errors never overwrite an unowned campaign", async () => {
  const nowMillis = Date.now();
  const campaignId = "claim-fails";
  const db = makeMockFirestore({
    [campaignId]: {
      campaignType: "console",
      status: "scheduled",
      scheduledAt: Timestamp.fromMillis(nowMillis - 1000),
      updatedAt: Timestamp.fromMillis(nowMillis - 1000),
      targetTopic: "development_topic",
      confirmedProductionSend: true,
    },
  });
  db.runTransaction = async () => {
    throw new Error("mocked transaction unavailable");
  };

  const result = await runDueCampaigns(50, {
    db,
    now: Timestamp.fromMillis(nowMillis),
    logger: quietLogger,
  });

  assert.equal(result.failed, 1);
  assert.equal(db.records.get(campaignId).status, "scheduled");
  assert.equal(result.errors[0].errorMessage, "mocked transaction unavailable");
});

test("missing indexes still select only due campaigns, oldest first before limiting", async () => {
  const at = (ms) => Timestamp.fromMillis(ms);
  const db = makeMockFirestore({
    future: { status: "scheduled", scheduledAt: at(4000) },
    later: { status: "scheduled", scheduledAt: at(2000) },
    first: { status: "scheduled", scheduledAt: at(1000) },
    cancelled: { status: "cancelled", scheduledAt: at(500) },
  });
  const collection = db.collection;
  db.collection = () => ({
    ...collection(),
    where: (...args) => ({
      get: () => collection().where(...args).get(),
      where: () => {
        throw Object.assign(new Error("The query requires an index"), { code: 9 });
      },
    }),
  });
  const result = await runDueCampaigns(1, {
    db, now: at(3000), logger: quietLogger,
    deliverCampaign: async () => { throw new Error("FCM offline"); },
  });
  assert.deepEqual(result.ids, ["first"]);
  assert.equal(result.sent, 0);
  assert.equal(db.records.get("first").errorMessage, "FCM offline");
  assert.equal(db.records.get("future").status, "scheduled");
  assert.equal(db.records.get("later").status, "scheduled");
});

test("logs Firestore index links when due-campaign queries need an index", async () => {
  const indexUrl = "https://console.firebase.google.com/v1/r/project/test/firestore/indexes";
  const logMessages = [];
  const failedQuery = {
    where() { return this; },
    orderBy() { return this; },
    limit() { return this; },
    get: async () => {
      throw new Error(`The query requires an index. Create it here: ${indexUrl}`);
    },
  };
  await assert.rejects(
    runDueCampaigns(50, {
      db: { collection: () => failedQuery },
      now: Timestamp.now(),
      logger: { info() {}, error: (...args) => logMessages.push(args.join(" ")) },
    }),
    /requires an index/,
  );
  assert.ok(logMessages.some((message) => message.includes(indexUrl)));
});

test("production cron stays off even with legacy and external opt-ins", () => {
  assert.equal(shouldStartCampaignScheduler(true, { NODE_ENV: "production" }), false);
  assert.equal(shouldStartCampaignScheduler(true, { npm_lifecycle_event: "start" }), false);
  assert.equal(shouldStartCampaignScheduler(true, {
    NODE_ENV: "development", npm_lifecycle_event: "start",
  }), false);
  assert.equal(shouldStartCampaignScheduler(true, { npm_lifecycle_event: "dev" }), false);
  assert.equal(shouldStartCampaignScheduler(true, {
    NODE_ENV: "production", ALLOW_SCHEDULER_ON_PROD: "false",
  }), false);
  assert.equal(shouldStartCampaignScheduler(true, { ALLOW_SCHEDULER_ON_PROD: "true" }), false);
  assert.equal(shouldStartCampaignScheduler(false, {}), true);
});

test("external scheduler requires independent authorization and preserves claims", async (t) => {
  const saved = process.env;
  t.after(() => { process.env = saved; });
  // Process-local test fixture only. No Firebase initialization or network access.
  process.env = {
    ...saved, FIREBASE_PROJECT_ID: "auth-b404a", FIREBASE_ENV_LABEL: "DEV",
    ALLOW_SCHEDULER_ON_PROD: "true", ALLOW_EXTERNAL_SCHEDULER_ON_PROD: "false",
    NOTIFICATION_SCHEDULER_SECRET: "unit-test-only",
  };
  const due = Timestamp.fromMillis(Date.now() - 1000);
  const campaign = {
    status: "scheduled", campaignType: "console", targetTopic: "qa_only",
    confirmedProductionSend: true, scheduledAt: due, updatedAt: due,
  };
  const db = makeMockFirestore({
    eligible: campaign,
    held: { ...campaign, confirmedProductionSend: false },
    unknown: { ...campaign, status: "unconfirmed" },
    legacyHeld: { status: "Scheduled", nextAttemptAt: due, audience: { all: true } },
  });
  const calls = [];
  const handlers = new Map();
  createNotificationApi({
    get() {}, delete() {},
    post(path, ...fns) { handlers.set(path, fns.at(-1)); },
  }, { schedulerDependencies: {
    db, logger: quietLogger, projectId: "auth-b404a",
    deliverCampaign: async (id) => {
      calls.push(id);
      await db.collection("push_notifications").doc(id).update({ status: "sent" });
      return { status: "sent" };
    },
    deliverNotification: async () => { calls.push("legacy"); return { status: "Sent" }; },
  } });
  const invoke = async (authorization, path = "/api/internal/push-notifications/run-due") => {
    const res = {
      status(code) { this.code = code; return this; },
      json(body) { return { code: this.code, body }; },
    };
    return handlers.get(path)({ headers: { authorization }, body: { confirmedProductionSend: true } }, res);
  };
  const valid = "Bearer unit-test-only";
  const check = "/api/internal/push-notifications/scheduler-check";
  assert.equal((await invoke(undefined, check)).code, 401);
  const probe = await invoke(valid, check);
  assert.equal(probe.code, 200);
  assert.equal(probe.body.externalEnabled, false);
  assert.equal(probe.body.embeddedDisabled, true);
  assert.equal(probe.body.protocol, 1);
  assert.equal(db.records.get("eligible").status, "scheduled");
  assert.deepEqual(calls, []);
  assert.equal((await invoke(valid)).code, 503);
  process.env.ALLOW_EXTERNAL_SCHEDULER_ON_PROD = "true";
  assert.equal(shouldStartCampaignScheduler(isProductionFirebaseProject()), false);
  await assert.rejects(runLocalNotificationScheduler(), { code: "SCHEDULER_DISABLED" });
  await assert.rejects(runDueCampaigns(50, { db }), { code: "SCHEDULER_DISABLED" });
  assert.equal((await invoke(valid, "/api/campaigns/run-scheduler")).code, 404);
  for (const auth of [undefined, "Basic unit-test-only", "Bearer invalid", "Bearer unit-test-fake"]) {
    assert.equal((await invoke(auth)).code, 401);
  }
  delete process.env.NOTIFICATION_SCHEDULER_SECRET;
  assert.equal((await invoke(valid)).code, 503);
  assert.deepEqual(calls, []);
  process.env.NOTIFICATION_SCHEDULER_SECRET = "unit-test-only";
  const responses = await Promise.all([invoke(valid), invoke(valid)]);
  assert.ok(responses.every(r => r.code === 200 && r.body.success));
  assert.equal(responses.reduce((sum, r) => sum + r.body.sent, 0), 1);
  assert.deepEqual(calls, ["eligible"]);
  assert.equal(db.records.get("held").status, "scheduled");
  assert.equal(db.records.get("unknown").status, "unconfirmed");
  assert.equal(db.records.get("legacyHeld").status, "Scheduled");
  process.env.FIREBASE_PROJECT_ID = "demo-iherd-unit";
  delete process.env.ALLOW_EXTERNAL_SCHEDULER_ON_PROD;
  assert.equal(shouldStartCampaignScheduler(isProductionFirebaseProject()), true);
  assert.equal((await invoke(valid)).code, 200);
  assert.equal((await invoke(undefined)).code, 401);
});

test("startup scheduler catches up due campaigns and logs its minute cadence", async () => {
  const nowMillis = Date.now();
  const campaignId = "startup-due";
  const db = makeMockFirestore({
    [campaignId]: {
      campaignType: "console",
      status: "scheduled",
      scheduledAt: Timestamp.fromMillis(nowMillis - 60 * 60 * 1000),
      updatedAt: Timestamp.fromMillis(nowMillis - 60 * 60 * 1000),
      targetTopic: "development_topic",
      confirmedProductionSend: true,
      targetType: "topic",
      title: "Title",
      message: "Body",
    },
  });
  let cronExpression;
  const schedulerLogs = [];
  const scheduler = startCampaignScheduler({
    cron: {
      schedule(expression) {
        cronExpression = expression;
        return { stop() {} };
      },
    },
    runDue: () => runDueCampaigns(50, {
      db,
      now: Timestamp.fromMillis(nowMillis),
      logger: quietLogger,
      deliverCampaign: async (id) => {
        await db.collection("push_notifications").doc(id).update({
          status: "sent",
          updatedAt: Timestamp.fromMillis(nowMillis),
        });
        return { status: "sent" };
      },
    }),
    logger: {
      info: (message) => schedulerLogs.push(message),
      error: (message) => schedulerLogs.push(message),
    },
  });
  const startupResult = await scheduler.startup;

  assert.equal(cronExpression, "* * * * *");
  assert.equal(startupResult.sent, 1);
  assert.equal(db.records.get(campaignId).status, "sent");
  assert.ok(schedulerLogs.some((message) => message.includes(campaignId)));
  assert.ok(schedulerLogs.some((message) => /startup run at .* UTC/.test(message)));
});

test("distinguishes missed schedules from unconfirmed interrupted sends", async () => {
  const nowMillis = Date.now();
  const lateId = "late-campaign";
  const stuckId = "stuck-campaign";
  const db = makeMockFirestore({
    [lateId]: {
      campaignType: "console",
      status: "scheduled",
      scheduledAt: Timestamp.fromMillis(nowMillis - 25 * 60 * 60 * 1000),
      updatedAt: Timestamp.fromMillis(nowMillis - 25 * 60 * 60 * 1000),
      targetTopic: "development_topic",
      confirmedProductionSend: true,
    },
    [stuckId]: {
      campaignType: "console",
      status: "sending",
      scheduledAt: null,
      updatedAt: Timestamp.fromMillis(nowMillis - 6 * 60 * 1000),
      targetTopic: "development_topic",
      confirmedProductionSend: true,
    },
  });
  const result = await runDueCampaigns(50, {
    db,
    now: Timestamp.fromMillis(nowMillis),
    logger: quietLogger,
    deliverCampaign: async () => assert.fail("Failed recovery records must not be sent."),
  });

  assert.equal(result.failed, 1);
  assert.equal(result.unconfirmed, 1);
  assert.equal(db.records.get(lateId).status, "failed");
  assert.equal(db.records.get(lateId).errorMessage, "Missed schedule (server was offline)");
  assert.equal(db.records.get(stuckId).status, "unconfirmed");
  assert.match(db.records.get(stuckId).errorMessage, /5 minutes/);
});

test("allows the optional development auth bypass only for loopback requests", () => {
  const previous = process.env.DEV_BYPASS_AUTH;
  try {
    process.env.DEV_BYPASS_AUTH = "true";
    assert.equal(isLocalDevBypassRequest({
      headers: { host: "127.0.0.1:5000" },
      socket: { remoteAddress: "::1" },
    }), true);
    assert.equal(isLocalDevBypassRequest({
      headers: { host: "192.168.1.20:5000" },
      socket: { remoteAddress: "192.168.1.5" },
    }), false);
    process.env.DEV_BYPASS_AUTH = "false";
    assert.equal(isLocalDevBypassRequest({
      headers: { host: "localhost:5000" },
      socket: { remoteAddress: "127.0.0.1" },
    }), false);
  } finally {
    if (previous === undefined) delete process.env.DEV_BYPASS_AUTH;
    else process.env.DEV_BYPASS_AUTH = previous;
  }
});
