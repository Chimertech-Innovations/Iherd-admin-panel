"use strict";

async function processCampaignCandidates(candidates, {
  claim,
  send,
  onError,
  now = Date.now(),
  logger = console,
}) {
  const result = { found: candidates.length, sent: 0, failed: 0, unconfirmed: 0, errors: [] };

  for (const candidate of candidates) {
    let claimResult;
    try {
      claimResult = await claim(candidate, now);
    } catch (error) {
      result.failed += 1;
      const errorMessage = String(error.message || "Campaign claim failed");
      result.errors.push({ id: candidate.id, errorMessage });
      logger.error(`[CampaignScheduler] Claim failed for ${candidate.id}:`, errorMessage);
      try {
        await onError(candidate, error, "claim");
      } catch (persistError) {
        logger.error(
          `[CampaignScheduler] Could not persist claim failure for ${candidate.id}:`,
          persistError.message,
        );
      }
      continue;
    }

    if (!claimResult || claimResult.type === "skipped") continue;
    if (claimResult.type === "missed" || claimResult.type === "stuck") {
      if (claimResult.type === "stuck") result.unconfirmed += 1;
      else result.failed += 1;
      if (claimResult.errorMessage) {
        result.errors.push({ id: candidate.id, errorMessage: claimResult.errorMessage });
      }
      continue;
    }
    if (claimResult.type !== "claimed") {
      result.failed += 1;
      const error = new Error("Campaign claim returned an unknown result.");
      result.errors.push({ id: candidate.id, errorMessage: error.message });
      logger.error(`[CampaignScheduler] ${error.message} (${candidate.id})`);
      try {
        await onError(candidate, error, "claim");
      } catch (persistError) {
        logger.error(
          `[CampaignScheduler] Could not persist claim failure for ${candidate.id}:`,
          persistError.message,
        );
      }
      continue;
    }

    try {
      const delivery = await send(candidate, claimResult.data);
      if (delivery?.status === "sent" || delivery === true) result.sent += 1;
      else if (delivery?.status === "unconfirmed") {
        result.unconfirmed += 1;
        result.errors.push({ id: candidate.id, errorMessage: delivery.errorMessage });
      } else {
        result.failed += 1;
        const errorMessage = String(
          delivery?.errorMessage || delivery?.lastError || "Campaign delivery failed.",
        );
        result.errors.push({ id: candidate.id, errorMessage });
        try {
          await onError(candidate, new Error(errorMessage), "send");
        } catch (persistError) {
          logger.error(
            `[CampaignScheduler] Could not persist delivery failure for ${candidate.id}:`,
            persistError.message,
          );
        }
      }
    } catch (error) {
      if (error.code === "RECEIPT_UNCONFIRMED") result.unconfirmed += 1;
      else result.failed += 1;
      const errorMessage = String(error.message || "Campaign delivery failed");
      result.errors.push({ id: candidate.id, errorMessage });
      logger.error(`[CampaignScheduler] Delivery failed for ${candidate.id}:`, errorMessage);
      try {
        await onError(candidate, error, "send");
      } catch (persistError) {
        logger.error(
          `[CampaignScheduler] Could not persist delivery failure for ${candidate.id}:`,
          persistError.message,
        );
      }
    }
  }

  return result;
}

function startCampaignScheduler({
  cron,
  runDue,
  logger = console,
  cronExpression = "* * * * *",
}) {
  const run = async (reason) => {
    const currentUtc = new Date().toISOString();
    logger.info(`[CampaignScheduler] ${reason} run at ${currentUtc} UTC.`);
    try {
      const result = await runDue();
      logger.info(
        `[CampaignScheduler] ${reason}: found ${result.found} due docs; ids: ${(result.ids || []).join(", ") || "(none)"}; sent ${result.sent}, failed ${result.failed}, unconfirmed ${result.unconfirmed || 0}.`,
      );
      for (const error of result.errors || []) {
        logger.error(`[CampaignScheduler] ${error.id || "Scheduler"}: ${error.errorMessage || error}`);
      }
      return result;
    } catch (error) {
      logger.error(
        `[CampaignScheduler] ${reason}: found 0 due docs; ids: (unavailable); run failed:`,
        error.message,
      );
      return null;
    }
  };
  const task = cron.schedule(cronExpression, () => {
    void run("minute");
  });
  logger.info(`[CampaignScheduler] Started with cron expression "${cronExpression}".`);
  const startup = run("startup");
  return { task, startup, cronExpression };
}

// Protected projects never run startup catch-up or minute cron, even with
// the legacy ALLOW_SCHEDULER_ON_PROD flag left over from an older deployment.
function shouldStartCampaignScheduler(isProductionProject) {
  return !isProductionProject;
}

// This permits the HTTP entry point only. Every call still requires a bearer secret.
function allowsExternalDispatch(isProductionProject, env = process.env) {
  return !isProductionProject ||
    env.ALLOW_EXTERNAL_SCHEDULER_ON_PROD?.trim().toLowerCase() === "true";
}

module.exports = {
  processCampaignCandidates, startCampaignScheduler, shouldStartCampaignScheduler,
  allowsExternalDispatch,
};
