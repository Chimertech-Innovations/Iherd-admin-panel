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
    if (!backendUrl) {
      throw new Error("NOTIFICATION_BACKEND_URL is not configured for the scheduler.");
    }

    const response = await fetch(
      `${backendUrl}/api/internal/push-notifications/run-due`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${schedulerSecret.value()}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(60000),
      },
    );
    if (!response.ok) {
      throw new Error(`Notification backend returned HTTP ${response.status}.`);
    }

    const result = await response.json();
    if (!result.success) {
      throw new Error("The notification backend could not process scheduled notifications.");
    }
    console.log("Scheduled notification dispatch completed.", {
      processed: result.processed,
      retryScheduled: result.retryScheduled,
      failed: result.failed,
    });
  },
);
