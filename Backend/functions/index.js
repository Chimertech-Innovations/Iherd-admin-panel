"use strict";

const { defineSecret } = require("firebase-functions/params");
const { onSchedule } = require("firebase-functions/v2/scheduler");

const schedulerSecret = defineSecret("NOTIFICATION_SCHEDULER_SECRET");

exports.dispatchScheduledNotifications = onSchedule(
  {
    region: "asia-south1",
    schedule: "every 1 minutes",
    timeZone: "UTC",
    retryCount: 3,
    maxRetrySeconds: 600,
    timeoutSeconds: 540,
    memory: "256MiB",
    secrets: [schedulerSecret],
  },
  async () => {
    const backendUrl = String(process.env.NOTIFICATION_BACKEND_URL || "").replace(/\/+$/, "");
    const mode = process.env.NOTIFICATION_DISPATCH_MODE || "probe";
    // Never forward a scheduler credential to a redirect, a different project
    // or an arbitrary environment-configured origin.
    if (backendUrl !== "https://iherdadminpanel.onrender.com" ||
        process.env.GCLOUD_PROJECT !== "auth-b404a" ||
        !["probe", "dispatch"].includes(mode) || !schedulerSecret.value()?.trim()) {
      throw new Error("Invalid scheduler configuration.");
    }
    async function call(action) {
      const response = await fetch(`${backendUrl}/api/internal/push-notifications/${action}`, {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${schedulerSecret.value()}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(120000),
      });
      if (!response.ok) throw new Error(`Notification backend returned HTTP ${response.status}.`);
      return response.json();
    }
    // An old backend lacks this endpoint. Never fall through to its run-due.
    const check = await call("scheduler-check");
    if (check.success !== true || check.projectId !== "auth-b404a" ||
        check.embeddedDisabled !== true || check.protocol !== 1) {
      throw new Error("Scheduler handover check failed.");
    }
    if (mode === "probe") {
      console.log("Scheduler probe passed. Dispatch is disabled in probe mode.");
      return;
    }
    if (!check.externalEnabled) throw new Error("External dispatch disabled.");
    const result = await call("run-due");
    if (result.success !== true) {
      throw new Error("The notification backend could not process scheduled notifications.");
    }
    console.log("Scheduled notification dispatch completed.", {
      sent: result.sent,
      retryScheduled: result.notifications?.retryScheduled,
      failed: result.failed,
    });
  },
);
