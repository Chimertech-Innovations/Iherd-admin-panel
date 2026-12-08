"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Timestamp } = require("firebase-admin/firestore");
const { startCampaignScheduler } = require("./campaignScheduler");
const {
  normalizeAudience,
  normalizeTranslations,
  getLocalizedCopy,
  hashToken,
  isInvalidFcmTokenError,
  classifySendResult,
  isAdminIdentity,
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
  isProductionFirebaseProject,
  serializeCampaign,
  needsProductionSendConfirmation,
  createCampaigns,
  duplicateCampaign,
  deleteCampaign,
  cancelCampaign,
  runDueCampaigns,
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
      if (records.has(id)) throw new Error("already exists");
      records.set(id, data);
    },
    update: async (data) => {
      records.set(id, { ...(records.get(id) || {}), ...data });
    },
    delete: async () => records.delete(id),
    collection: () => ({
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
  assert.throws(() => normalizeCampaignLanguage("kn"), { code: "INVALID_LANGUAGE" });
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
      false,
    );
  } finally {
    if (previousProject === undefined) delete process.env.FIREBASE_PROJECT_ID;
    else process.env.FIREBASE_PROJECT_ID = previousProject;
    if (previousLabel === undefined) delete process.env.FIREBASE_ENV_LABEL;
    else process.env.FIREBASE_ENV_LABEL = previousLabel;
  }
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

test("does not accept user-editable Supabase metadata as administrator authorization", () => {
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

test("claim failures are persisted as failed even when the claim transaction throws", async () => {
  const nowMillis = Date.now();
  const campaignId = "claim-fails";
  const db = makeMockFirestore({
    [campaignId]: {
      campaignType: "console",
      status: "scheduled",
      scheduledAt: Timestamp.fromMillis(nowMillis - 1000),
      updatedAt: Timestamp.fromMillis(nowMillis - 1000),
      targetTopic: "development_topic",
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
  assert.equal(db.records.get(campaignId).status, "failed");
  assert.equal(db.records.get(campaignId).errorMessage, "mocked transaction unavailable");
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

test("marks missed schedules and stale sending campaigns failed with explicit reasons", async () => {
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
    },
    [stuckId]: {
      campaignType: "console",
      status: "sending",
      scheduledAt: null,
      updatedAt: Timestamp.fromMillis(nowMillis - 6 * 60 * 1000),
      targetTopic: "development_topic",
    },
  });
  const result = await runDueCampaigns(50, {
    db,
    now: Timestamp.fromMillis(nowMillis),
    logger: quietLogger,
    deliverCampaign: async () => assert.fail("Failed recovery records must not be sent."),
  });

  assert.equal(result.failed, 2);
  assert.equal(db.records.get(lateId).status, "failed");
  assert.equal(db.records.get(lateId).errorMessage, "Missed schedule (server was offline)");
  assert.equal(db.records.get(stuckId).status, "failed");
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
