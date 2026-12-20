"use strict";

const { FieldPath } = require("firebase-admin/firestore");
const {
  TOKEN_COLLECTION, SUPPORTED_ROLES, deviceLanguage, validDeviceToken, hashToken,
  syncTopics, matches, bounded,
} = require("./deviceTopics");

async function inspect(db, doc) {
  const data = doc.data();
  if (data.active !== true && !(data.active === false && data.topicSync?.pending)) return "inactive";
  if (!validDeviceToken(data.fcmToken)) return "malformed";
  // Only the hash-keyed owner can change membership. Quarantine legacy aliases.
  if (hashToken(data.fcmToken) !== doc.id) return "noncanonical";
  if (!data.active) return { ref: doc.ref, expected: data };
  if (!SUPPORTED_ROLES.has(data.role) || typeof data.userId !== "string" ||
      !data.userId || data.userId.includes("/")) return "unknownOwnerOrRole";
  if (matches(data)) return "synced";
  const user = db.collection("users").doc(data.userId);
  const [profile, role] = await Promise.all([
    user.get(), user.collection("roles").doc(data.role).get(),
  ]);
  if (!role.exists) return "missingRole";
  const trusted = deviceLanguage(profile.data()?.language);
  const language = deviceLanguage(data.preferredLanguage);
  if (trusted && language && trusted !== language) return "languageConflict";
  // Legacy records without a language can use a verified profile locale.
  return { ref: doc.ref, expected: data, fallback: trusted };
}

async function backfill({ db, messaging, dryRun = true, pageSize = 200, wait }) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) throw new RangeError("Invalid page size");
  if (!dryRun && !messaging) throw new Error("Messaging required for apply");
  const stats = { dryRun, scanned: 0, pages: 0, eligible: 0, globalOnly: 0, cleanup: 0,
    succeeded: 0, failed: 0, skipped: 0, reasons: {} };
  function record(reason) {
    if (reason === "success") { stats.succeeded++; return; }
    if (["invalid", "busy", "failed", "changed"].includes(reason)) stats.failed++;
    else stats.skipped++;
    stats.reasons[reason] = (stats.reasons[reason] || 0) + 1;
  }
  let cursor;
  for (;;) {
    let query = db.collection(TOKEN_COLLECTION).orderBy(FieldPath.documentId()).limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    stats.pages++;
    stats.scanned += page.size;
    const entries = [];
    for (const item of await bounded(page.docs, doc => inspect(db, doc))) {
      if (typeof item === "string") { record(item); continue; }
      stats.eligible++;
      if (!item.expected.active) stats.cleanup++;
      else if (!deviceLanguage(item.expected.preferredLanguage) && !item.fallback) stats.globalOnly++;
      entries.push(item);
    }
    if (!dryRun) {
      const results = await syncTopics({ db, messaging, entries, wait });
      results.forEach(record);
    }
    if (page.size < pageSize) break;
    cursor = page.docs.at(-1);
  }
  return stats;
}

async function main(args) {
  // Explicit project selection and a second acknowledgement for live changes.
  const [project, mode = "--dry-run", confirmation] = args;
  const dryRun = mode === "--dry-run";
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project || "") ||
      (dryRun ? args.length > 2 : mode !== "--apply" || args.length !== 3 || confirmation !== project)) {
    throw new Error("Usage: node backfillDeviceTopics.js PROJECT_ID [--dry-run | --apply PROJECT_ID]");
  }
  if (!dryRun && process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Refusing mixed emulator and FCM");
  const { initializeApp, deleteApp } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");
  const app = initializeApp({ projectId: project });
  try {
    const stats = await backfill({
      db: getFirestore(app), dryRun,
      messaging: dryRun ? undefined : require("firebase-admin/messaging").getMessaging(app),
    });
    console.log(JSON.stringify(stats));
    if (stats.failed) process.exitCode = 1;
  } finally {
    await deleteApp(app);
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message?.startsWith("Usage:") ? error.message : "Backfill aborted. Check configuration and retry.");
  process.exitCode = 1;
});

module.exports = { backfill };
