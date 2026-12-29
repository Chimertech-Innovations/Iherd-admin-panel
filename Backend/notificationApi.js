"use strict";

const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const ipaddr = require("ipaddr.js");
const { getApp, getApps } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const {
  FieldPath,
  FieldValue,
  Timestamp,
  getFirestore,
} = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");
const { getStorage } = require("firebase-admin/storage");
const {
  processCampaignCandidates, shouldStartCampaignScheduler, allowsExternalDispatch,
} = require("./campaignScheduler");

const NOTIFICATION_COLLECTION = "push_notifications";
const {
  TOKEN_COLLECTION, SUPPORTED_ROLES, SUPPORTED_LANGUAGES, hashToken, deviceLanguage,
  validDeviceToken, isInvalidFcmTokenError, syncTopics, pendingTopics,
} = require("./deviceTopics");
const DELIVERY_RESULTS_COLLECTION = "delivery_results";
const VALID_STATUSES = new Set([
  "Scheduled",
  "Processing",
  "Sent",
  "Partially Failed",
  "unconfirmed",
  "Failed",
  "Cancelled",
]);
const MAX_TITLE_LENGTH = 120;
const MAX_MESSAGE_LENGTH = 3000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_DOWNLOAD_MS = 10000;
const MAX_IMAGE_REDIRECTS = 3;
const FCM_BATCH_SIZE = 500;
const MAX_SCHEDULE_ATTEMPTS = 5;
const LEASE_DURATION_MS = 5 * 60 * 1000;
const CAMPAIGN_LANGUAGES = new Set([...SUPPORTED_LANGUAGES, "all"]);
const RESERVED_CAMPAIGN_DATA_KEYS = new Set([
  "from",
  "message_type",
  "notification_id",
  "notificationid",
  "title",
  "body",
  "route",
]);

const supabaseJwksCache = new Map();

function requestError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function normalizeText(value, field, maxLength) {
  if (typeof value !== "string") {
    throw requestError(400, "INVALID_PAYLOAD", `${field} is required.`);
  }
  const text = value.trim();
  if (!text || text.length > maxLength) {
    throw requestError(
      400,
      "INVALID_PAYLOAD",
      `${field} must be between 1 and ${maxLength} characters.`,
    );
  }
  return text;
}

function normalizeAudience(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw requestError(400, "INVALID_AUDIENCE", "Choose one or more audience roles.");
  }

  const all = value.all === true;
  const rawRoles = Array.isArray(value.roles) ? value.roles : [];
  if (rawRoles.some((role) => typeof role !== "string")) {
    throw requestError(400, "INVALID_AUDIENCE", "Audience roles must be strings.");
  }
  const roles = [...new Set(rawRoles.map((role) => {
    const normalized = role.trim().toLowerCase();
    return normalized === "vet" ? "veterinarian" : normalized;
  }))];

  if (all && roles.length > 0) {
    throw requestError(
      400,
      "INVALID_AUDIENCE",
      "Select All users or specific roles, not both.",
    );
  }
  if (roles.some((role) => !SUPPORTED_ROLES.has(role))) {
    throw requestError(400, "INVALID_AUDIENCE", "Audience contains an unsupported role.");
  }
  if (!all && roles.length === 0) {
    throw requestError(400, "INVALID_AUDIENCE", "Choose one or more audience roles.");
  }

  return { all, roles: all ? [] : roles };
}

function normalizeTranslations(value, englishTitle, englishMessage) {
  const translations = {
    en: { title: englishTitle, message: englishMessage },
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return translations;
  }

  for (const language of [...SUPPORTED_LANGUAGES].filter(code => code !== "en")) {
    const entry = value[language];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const title = typeof entry.title === "string" ? entry.title.trim() : "";
    const message = typeof entry.message === "string" ? entry.message.trim() : "";
    if (title && message) {
      if (title.length > MAX_TITLE_LENGTH || message.length > MAX_MESSAGE_LENGTH) {
        throw requestError(400, "INVALID_TRANSLATION", `${language} translation is too long.`);
      }
      translations[language] = { title, message };
    }
  }
  return translations;
}

function getLocalizedCopy(translations, language) {
  const normalizedLanguage = SUPPORTED_LANGUAGES.has(language) ? language : "en";
  const english = translations?.en;
  const selected = translations?.[normalizedLanguage];
  if (selected?.title && selected?.message) return selected;
  return english;
}

function classifySendResult(acceptedCount, failedCount) {
  if (acceptedCount > 0 && failedCount > 0) return "Partially Failed";
  if (acceptedCount > 0) return "Sent";
  return "Failed";
}

function parseBearerToken(req) {
  const authorization = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  return match ? match[1].trim() : "";
}

function isLocalDevBypassRequest(req) {
  if (String(process.env.DEV_BYPASS_AUTH || "").toLowerCase() !== "true") return false;
  if (isProductionFirebaseProject()) return false;
  const hostHeader = String(req.headers?.host || "");
  let hostname = "";
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return false;
  }
  const address = String(req.socket?.remoteAddress || req.connection?.remoteAddress || "")
    .replace(/^::ffff:/i, "")
    .toLowerCase();
  const localHost = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  const localAddress = address === "::1" || /^127(?:\.\d{1,3}){3}$/.test(address);
  return localHost && localAddress;
}

function splitAllowlist(value) {
  return new Set(
    String(value || "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
}

function isTrustedAdminClaim(claims) {
  const appMetadata = claims.app_metadata || {};
  const values = [
    claims.admin === true ? "admin" : "",
    claims.is_admin === true ? "admin" : "",
    claims.role,
    appMetadata.role,
    ...(Array.isArray(appMetadata.roles) ? appMetadata.roles : []),
  ];
  return values.some((value) =>
    typeof value === "string" &&
    ["admin", "administrator", "super admin", "owner"].includes(value.trim().toLowerCase()),
  );
}

function isAdminIdentity(identity) {
  if (isTrustedAdminClaim(identity.claims)) return true;

  const allowedUids = splitAllowlist(process.env.NOTIFICATION_ADMIN_UIDS);
  const allowedEmails = splitAllowlist(
    process.env.NOTIFICATION_ADMIN_EMAILS ||
      process.env.ADMIN_EMAILS ||
      process.env.VITE_ADMIN_EMAIL,
  );
  if (allowedUids.size === 0 && allowedEmails.size === 0) return null;

  return allowedUids.has(String(identity.uid || "").toLowerCase()) ||
    allowedEmails.has(String(identity.email || "").toLowerCase());
}

async function getSupabaseJwks(supabaseUrl, refresh = false) {
  const cached = supabaseJwksCache.get(supabaseUrl);
  if (!refresh && cached && cached.expiresAt > Date.now()) return cached.keys;

  const response = await fetch(
    `${supabaseUrl}/auth/v1/.well-known/jwks.json`,
    { signal: AbortSignal.timeout(5000) },
  );
  if (!response.ok) {
    throw requestError(503, "AUTH_PROVIDER_UNAVAILABLE", "Could not verify the administrator session.");
  }
  const body = await response.json();
  if (!Array.isArray(body.keys)) {
    throw requestError(503, "AUTH_PROVIDER_UNAVAILABLE", "The administrator auth keys are unavailable.");
  }
  supabaseJwksCache.set(supabaseUrl, {
    keys: body.keys,
    expiresAt: Date.now() + 60 * 60 * 1000,
  });
  return body.keys;
}

async function verifySupabaseToken(token) {
  const supabaseUrl = String(
    process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "",
  ).replace(/\/+$/, "");
  if (!supabaseUrl) {
    throw requestError(401, "INVALID_TOKEN", "The bearer token is not valid.");
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    throw requestError(401, "INVALID_TOKEN", "The bearer token is not valid.");
  }

  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw requestError(401, "INVALID_TOKEN", "The bearer token is not valid.");
  }

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], "base64url");
  let signatureValid = false;

  if (header.alg === "HS256") {
    const secret = process.env.SUPABASE_JWT_SECRET;
    if (!secret) {
      throw requestError(503, "AUTH_PROVIDER_UNAVAILABLE", "Supabase JWT verification is not configured.");
    }
    const expected = crypto.createHmac("sha256", secret).update(signingInput).digest();
    signatureValid =
      signature.length === expected.length &&
      crypto.timingSafeEqual(signature, expected);
  } else if (header.alg === "ES256" || header.alg === "RS256") {
    let keys = await getSupabaseJwks(supabaseUrl);
    let jwk = keys.find((candidate) => candidate.kid === header.kid);
    if (!jwk) {
      keys = await getSupabaseJwks(supabaseUrl, true);
      jwk = keys.find((candidate) => candidate.kid === header.kid);
    }
    if (!jwk) {
      throw requestError(401, "INVALID_TOKEN", "The bearer token signing key is not recognized.");
    }
    const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
    signatureValid = header.alg === "ES256"
      ? crypto.verify("sha256", signingInput, { key: publicKey, dsaEncoding: "ieee-p1363" }, signature)
      : crypto.verify("RSA-SHA256", signingInput, publicKey, signature);
  } else {
    throw requestError(401, "INVALID_TOKEN", "The bearer token algorithm is not supported.");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (
    !signatureValid ||
    claims.iss !== `${supabaseUrl}/auth/v1` ||
    !audience.includes("authenticated") ||
    !claims.sub ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= nowSeconds ||
    (Number.isFinite(claims.nbf) && claims.nbf > nowSeconds)
  ) {
    throw requestError(401, "INVALID_TOKEN", "The bearer token is not valid.");
  }

  return {
    uid: claims.sub,
    email: claims.email || "",
    claims,
    provider: "supabase",
  };
}

async function verifyFirebaseToken(token) {
  const claims = await getAuth().verifyIdToken(token, true);
  return {
    uid: claims.uid,
    email: claims.email || "",
    claims,
    provider: "firebase",
  };
}

// Only use the Firebase notification role when the server has no allowlist.
// Read the current account so grants and removals apply to existing sessions.
async function canManageNotifications(identity, auth) {
  const allowed = isAdminIdentity(identity);
  if (allowed !== null || identity.provider !== "firebase") return allowed;
  const account = await (auth || getAuth()).getUser(identity.uid);
  return account.uid === identity.uid && !account.disabled &&
    account.customClaims?.iherdNotificationsAdmin === true;
}

async function authenticateAdmin(req, res, next) {
  if (isLocalDevBypassRequest(req)) {
    req.notificationAdmin = {
      uid: "local-development",
      email: "local-dev@localhost",
      claims: {},
      provider: "local-dev-bypass",
    };
    return next();
  }
  const token = parseBearerToken(req);
  if (!token) {
    console.warn("[Notification API] Admin request missing bearer token.");
    return res.status(401).json({ success: false, code: "AUTH_REQUIRED", error: "Administrator authentication is required." });
  }

  let identity;
  try {
    try {
      identity = await verifyFirebaseToken(token);
    } catch (firebaseError) {
      if (firebaseError.status === 503) throw firebaseError;
      identity = await verifySupabaseToken(token);
    }
  } catch (error) {
    const status = error.status || 401;
    console.warn(
      `[Notification API] Admin authentication failed (${status}): ${error.code || "INVALID_TOKEN"}.`,
    );
    return res.status(status).json({
      success: false,
      code: error.code || "INVALID_TOKEN",
      error: status === 401 ? "The administrator session is invalid or expired." : error.message,
    });
  }

  let authorized;
  try {
    authorized = await canManageNotifications(identity);
  } catch {
    return res.status(503).json({
      success: false, code: "ADMIN_LOOKUP_FAILED",
      error: "Could not verify notification permissions. Please retry.",
    });
  }
  if (authorized === null) {
    console.error("[Notification API] Admin allowlist is not configured.");
    return res.status(503).json({
      success: false,
      code: "ADMIN_ALLOWLIST_NOT_CONFIGURED",
      error: "Configure NOTIFICATION_ADMIN_EMAILS or NOTIFICATION_ADMIN_UIDS on the backend.",
    });
  }
  if (!authorized) {
    console.warn("[Notification API] Admin request was forbidden.");
    return res.status(403).json({ success: false, code: "ADMIN_REQUIRED", error: "Administrator access is required." });
  }

  req.notificationAdmin = identity;
  return next();
}

async function authenticateMobileUser(req, res, next, auth) {
  const token = parseBearerToken(req);
  if (!token) {
    return res.status(401).json({ success: false, code: "AUTH_REQUIRED", error: "A Firebase user session is required." });
  }
  try {
    const claims = await (auth || getAuth()).verifyIdToken(token, true);
    if (!claims.uid || claims.firebase?.sign_in_provider === "anonymous") {
      return res.status(401).json({ success: false, code: "AUTH_REQUIRED", error: "Sign in to register a device." });
    }
    req.mobileUser = claims;
    return next();
  } catch {
    return res.status(401).json({ success: false, code: "INVALID_TOKEN", error: "The Firebase user session is invalid or expired." });
  }
}

function validateTimeZone(timeZone) {
  if (typeof timeZone !== "string" || !timeZone.trim() || timeZone.length > 100) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function validateImageUrl(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > 2048) {
    throw requestError(400, "INVALID_IMAGE_URL", "The notification image URL is invalid.");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw requestError(400, "INVALID_IMAGE_URL", "The notification image URL is invalid.");
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
    throw requestError(400, "INVALID_IMAGE_URL", "The image URL must use HTTPS.");
  }
  return url.toString();
}

function normalizeCampaignImageUrl(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > 2048) {
    throw requestError(400, "INVALID_IMAGE_URL", "The notification image URL is invalid.");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw requestError(400, "INVALID_IMAGE_URL", "The notification image URL is invalid.");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    (url.port && url.port !== (url.protocol === "https:" ? "443" : "80"))
  ) {
    throw requestError(
      400,
      "INVALID_IMAGE_URL",
      "Enter a public HTTP or HTTPS image URL without credentials or a custom port.",
    );
  }
  url.hash = "";
  return url.toString();
}

function isPublicIpAddress(value) {
  if (typeof value !== "string") return false;
  const address = value.replace(/^\[|\]$/g, "");
  if (!net.isIP(address)) return false;
  try {
    return ipaddr.process(address).range() === "unicast";
  } catch {
    return false;
  }
}

async function resolvePublicImageHost(hostname, lookup = dns.lookup) {
  const address = hostname.replace(/^\[|\]$/g, "");
  const literalFamily = net.isIP(address);
  const addresses = literalFamily
    ? [{ address, family: literalFamily }]
    : await lookup(address, { all: true, verbatim: true });
  if (
    !Array.isArray(addresses) ||
    addresses.length === 0 ||
    addresses.some((entry) => !isPublicIpAddress(entry.address))
  ) {
    throw requestError(
      400,
      "UNSAFE_IMAGE_URL",
      "The image URL must resolve only to public IP addresses.",
    );
  }
  return addresses[0];
}

function requestImageResponse(url, address, timeoutMs = MAX_IMAGE_DOWNLOAD_MS) {
  const transport = url.protocol === "https:" ? https : http;
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const options = {
    protocol: url.protocol,
    hostname,
    port: url.port || undefined,
    path: `${url.pathname}${url.search}`,
    method: "GET",
    headers: {
      Accept: "image/jpeg, image/png, image/webp",
      "Accept-Encoding": "identity",
      "User-Agent": "iHerd-NotificationImageFetcher/1.0",
    },
    agent: false,
    lookup: (_hostname, options, callback) => {
      // Node's dual-stack connection logic asks for a list. Keep both forms
      // pinned to the same validated public address.
      if (options.all) return callback(null, [address]);
      callback(null, address.address, address.family);
    },
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const request = transport.request(options, (response) => {
      const statusCode = response.statusCode || 0;
      const headers = response.headers;
      if (statusCode >= 300 && statusCode < 400) {
        finish(null, { statusCode, headers, body: Buffer.alloc(0) });
        response.destroy();
        return;
      }
      if (statusCode !== 200) {
        finish(requestError(
          400,
          "IMAGE_DOWNLOAD_FAILED",
          "The image URL did not return a successful response.",
        ));
        response.destroy();
        return;
      }

      const contentLength = Number(headers["content-length"]);
      if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
        finish(requestError(
          413,
          "IMAGE_TOO_LARGE",
          "Notification images must be 5 MB or smaller.",
        ));
        response.destroy();
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      response.on("data", (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_IMAGE_BYTES) {
          response.destroy();
          request.destroy();
          finish(requestError(
            413,
            "IMAGE_TOO_LARGE",
            "Notification images must be 5 MB or smaller.",
          ));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        finish(null, {
          statusCode,
          headers,
          body: Buffer.concat(chunks, totalBytes),
        });
      });
      response.on("aborted", () => finish(requestError(
        400,
        "IMAGE_DOWNLOAD_FAILED",
        "The image server closed the connection before completing the download.",
      )));
      response.on("error", (error) => finish(error));
    });
    const timer = setTimeout(() => {
      request.destroy(requestError(
        400,
        "IMAGE_DOWNLOAD_TIMEOUT",
        "The image server took too long to respond.",
      ));
    }, timeoutMs);
    request.on("error", (error) => {
      finish(error.status ? error : requestError(
        400,
        "IMAGE_DOWNLOAD_FAILED",
        "The image could not be downloaded from that URL.",
      ));
    });
    request.end();
  });
}

async function downloadCampaignImage(value, dependencies = {}) {
  let url = new URL(normalizeCampaignImageUrl(value));
  const timeoutMs = dependencies.timeoutMs || MAX_IMAGE_DOWNLOAD_MS;
  const deadline = Date.now() + timeoutMs;
  for (let redirectCount = 0; redirectCount <= MAX_IMAGE_REDIRECTS; redirectCount += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw requestError(400, "IMAGE_DOWNLOAD_TIMEOUT", "The image server took too long to respond.");
    }
    let address;
    try {
      let timeout;
      address = await Promise.race([
        resolvePublicImageHost(url.hostname, dependencies.lookup || dns.lookup),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(requestError(
            400,
            "IMAGE_DOWNLOAD_TIMEOUT",
            "The image server took too long to respond.",
          )), remainingMs);
        }),
      ]).finally(() => clearTimeout(timeout));
    } catch (error) {
      if (error.status) throw error;
      throw requestError(400, "IMAGE_DNS_FAILED", "The image host could not be resolved.");
    }
    const response = await (dependencies.requestImageResponse || requestImageResponse)(
      url,
      address,
      remainingMs,
    );
    if (response.statusCode >= 300 && response.statusCode < 400) {
      const location = response.headers.location;
      if (typeof location !== "string" || redirectCount === MAX_IMAGE_REDIRECTS) {
        throw requestError(
          400,
          "IMAGE_REDIRECT_INVALID",
          "The image URL returned an unsupported redirect.",
        );
      }
      const redirectedUrl = normalizeCampaignImageUrl(new URL(location, url).toString());
      if (url.protocol === "https:" && new URL(redirectedUrl).protocol !== "https:") {
        throw requestError(
          400,
          "IMAGE_REDIRECT_INVALID",
          "Secure image URLs cannot redirect to an insecure address.",
        );
      }
      url = new URL(redirectedUrl);
      continue;
    }

    const mimeType = String(response.headers["content-type"] || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const bytes = Buffer.isBuffer(response.body) ? response.body : Buffer.from(response.body || []);
    if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
      throw requestError(
        400,
        "UNSUPPORTED_IMAGE",
        "The image must be a JPEG, PNG, or WebP file.",
      );
    }
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES || !validateImageBytes(bytes, mimeType)) {
      throw requestError(
        bytes.length > MAX_IMAGE_BYTES ? 413 : 400,
        bytes.length > MAX_IMAGE_BYTES ? "IMAGE_TOO_LARGE" : "INVALID_IMAGE",
        bytes.length > MAX_IMAGE_BYTES
          ? "Notification images must be 5 MB or smaller."
          : "The downloaded file is not a valid supported image.",
      );
    }
    return { bytes, mimeType };
  }
  throw requestError(400, "IMAGE_REDIRECT_INVALID", "The image URL returned too many redirects.");
}

function isFirebaseStorageDownloadUrl(value, bucketName) {
  if (typeof value !== "string" || !bucketName) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    if (url.hostname === "firebasestorage.googleapis.com") {
      const match = url.pathname.match(/^\/v0\/b\/([^/]+)\/o\/[^/]+$/);
      return Boolean(match && decodeURIComponent(match[1]) === bucketName);
    }
    if (url.hostname === "storage.googleapis.com") {
      return decodeURIComponent(url.pathname.split("/")[1] || "") === bucketName;
    }
  } catch {
    return false;
  }
  return false;
}

function normalizeTopic(value) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.trim().length > 900 ||
    !/^[A-Za-z0-9\-_.~%]+$/.test(value.trim())
  ) {
    throw requestError(400, "INVALID_TARGET", "Enter a valid FCM topic name.");
  }
  return value.trim();
}

function normalizeCampaignLanguage(value) {
  const language = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!CAMPAIGN_LANGUAGES.has(language)) {
    throw requestError(400, "INVALID_LANGUAGE", "Choose a supported campaign language or all languages.");
  }
  return language;
}

function resolveCampaignTopic(targetType, language, topic) {
  if (targetType === "segment") {
    language = normalizeCampaignLanguage(language);
    return language === "all" ? "all_users" : `all_users_${language}`;
  }
  if (targetType === "topic") return normalizeTopic(topic);
  throw requestError(400, "INVALID_TARGET", "Choose a user segment or FCM topic.");
}

function normalizeCampaignData(value) {
  if (value == null) return {};
  if (!Array.isArray(value) || value.length > 20) {
    throw requestError(400, "INVALID_DATA", "Custom data must contain at most 20 key/value rows.");
  }
  const result = {};
  for (const row of value) {
    const key = typeof row?.key === "string" ? row.key.trim() : "";
    const dataValue = typeof row?.value === "string" ? row.value : "";
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(key)) {
      throw requestError(400, "INVALID_DATA", "Custom data keys may contain letters, numbers, underscores, dots, and hyphens.");
    }
    if (RESERVED_CAMPAIGN_DATA_KEYS.has(key.toLowerCase())) {
      throw requestError(400, "RESERVED_DATA_KEY", `The custom data key "${key}" is reserved.`);
    }
    if (dataValue.length > 1000) {
      throw requestError(400, "INVALID_DATA", "Custom data values must be 1,000 characters or fewer.");
    }
    if (
      key.toLowerCase() === "destination" &&
      /^(?:https?:|javascript:|data:)/i.test(dataValue.trim())
    ) {
      throw requestError(400, "INVALID_DESTINATION", "Destination must be an in-app destination, not an external URL.");
    }
    if (Object.hasOwn(result, key)) {
      throw requestError(400, "INVALID_DATA", `The custom data key "${key}" is duplicated.`);
    }
    if (key.toLowerCase() === "image_url" && dataValue) {
      result[key] = validateImageUrl(dataValue);
      continue;
    }
    result[key] = dataValue;
  }
  return result;
}

function isProductionFirebaseProject() {
  const activeProjectId = getApps().length > 0 ? getApp().options.projectId : "";
  const projectId = String(
    activeProjectId ||
      process.env.FIREBASE_PROJECT_ID ||
      process.env.VITE_FIREBASE_PROJECT_ID ||
      process.env.GOOGLE_CLOUD_PROJECT ||
      "auth-b404a",
  ).toLowerCase();
  const environmentLabel = String(
    process.env.FIREBASE_ENV_LABEL || process.env.VITE_FIREBASE_ENV_LABEL || "",
  ).trim().toUpperCase();
  return ["auth-b404a", "iherd"].includes(projectId.trim()) || environmentLabel === "PROD";
}

function needsProductionSendConfirmation(data) {
  const hasRoles = Array.isArray(data.audience?.roles) && data.audience.roles.length > 0;
  const broad = data.audience?.all === true || hasRoles || data.campaignType === "console" ||
    data.targetType === "topic" || data.targetType === "segment" || Boolean(data.targetTopic);
  return broad && data.confirmedProductionSend !== true;
}

function requireLocalSchedulerEnabled() {
  if (!shouldStartCampaignScheduler(isProductionFirebaseProject())) {
    throw requestError(503, "SCHEDULER_DISABLED", "Local scheduling is disabled for production Firebase projects.");
  }
}

function campaignStatusLabel(status) {
  switch (status) {
    case "unconfirmed":
      return "Unconfirmed";
    case "Sent":
    case "sent":
      return "Completed";
    case "Processing":
    case "sending":
      return "Sending";
    case "Partially Failed":
    case "failed":
      return "Failed";
    case "draft":
      return "Draft";
    case "scheduled":
      return "Scheduled";
    case "cancelled":
      return "Cancelled";
    default:
      return status || "Draft";
  }
}

function asIso(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate().toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function serializeNotification(id, data) {
  return {
    ...data,
    id,
    notificationId: data.notificationId || id,
    createdAt: asIso(data.createdAt),
    updatedAt: asIso(data.updatedAt),
    scheduledAt: asIso(data.scheduledAt),
    nextAttemptAt: asIso(data.nextAttemptAt),
    sentAt: asIso(data.sentAt),
    startedAt: asIso(data.startedAt),
    completedAt: asIso(data.completedAt),
    cancelledAt: asIso(data.cancelledAt),
    processingStartedAt: asIso(data.processingStartedAt),
  };
}

function serializeCampaign(id, data) {
  const serialized = serializeNotification(id, data);
  delete serialized.imageSourceHash;
  const legacyRoles = Array.isArray(data.audience?.roles)
    ? data.audience.roles.map((role) => String(role)).join(", ")
    : "";
  const hasLanguageCopies = ["en", "hi", "ta"].every(
    (language) =>
      typeof data.translations?.[language]?.title === "string" &&
      typeof data.translations?.[language]?.message === "string",
  );
  return {
    ...serialized,
    campaignType: data.campaignType || "legacy",
    groupId: data.groupId || id,
    language: data.language || (hasLanguageCopies ? "all" : "en"),
    targetType: data.targetType || (data.audience?.all ? "segment" : "topic"),
    targetTopic: data.campaignType === "console"
      ? data.targetTopic || ""
      : data.targetTopic ||
        (data.audience?.all ? "all_users" : legacyRoles ? `Roles: ${legacyRoles}` : "Unknown target"),
    estimatedAudience: data.campaignType === "console" ? null : data.estimatedAudience ?? null,
    sendsCount: data.campaignType === "console" ? null : data.sendsCount ?? data.acceptedCount ?? null,
    successCount: data.campaignType === "console" ? null : data.successCount ?? data.acceptedCount ?? null,
    failureCount: data.failureCount ?? data.failedCount ?? 0,
  };
}

function serializeAdminSystemNotification(id, data) {
  const notificationTime =
    [data.createdAt, data.timestamp, data.datetime, data.time]
      .map(asIso)
      .find(Boolean) || null;

  return {
    ...data,
    id,
    createdAt: notificationTime,
    timestamp: asIso(data.timestamp) || notificationTime,
    datetime: asIso(data.datetime) || notificationTime,
    time: asIso(data.time) || notificationTime,
  };
}

function getNotificationBody(body) {
  const title = normalizeText(body?.title, "Title", MAX_TITLE_LENGTH);
  const message = normalizeText(body?.message, "Message", MAX_MESSAGE_LENGTH);
  const audience = normalizeAudience(body?.audience);
  const translations = normalizeTranslations(body?.translations, title, message);
  const imageUrl = validateImageUrl(body?.imageUrl);
  return { title, message, audience, translations, imageUrl };
}

function normalizeCampaignInput(body) {
  const action = body?.action;
  if (!["publish", "schedule", "draft"].includes(action)) {
    throw requestError(400, "INVALID_ACTION", "Choose publish, schedule, or draft.");
  }
  const isDraft = action === "draft";
  if (!isDraft && body?.targetType !== "segment" && body?.targetType !== "topic") {
    throw requestError(400, "INVALID_TARGET", "Choose a user segment or FCM topic.");
  }
  const targetType = body?.targetType === "topic" ? "topic" : "segment";
  if (!isDraft && targetType === "segment" && !body?.language && !body?.createLanguageCopies) {
    throw requestError(400, "INVALID_LANGUAGE", "Select a language or explicitly choose all languages.");
  }
  const language = normalizeCampaignLanguage(body?.language ?? "all");
  const notificationName = typeof body?.notificationName === "string"
    ? body.notificationName.trim()
    : "";
  if (!isDraft && notificationName.length > 100) {
    throw requestError(400, "INVALID_NAME", "Notification names must be 100 characters or fewer.");
  }
  const channelId = typeof body?.channelId === "string" && body.channelId.trim()
    ? body.channelId.trim()
    : isDraft && typeof body?.channelId === "string" ? "" : "iherd_updates";
  if (!isDraft && !/^[A-Za-z0-9_-]{1,100}$/.test(channelId)) {
    throw requestError(400, "INVALID_CHANNEL", "The Android notification channel is invalid.");
  }
  const soundEnabled = body?.soundEnabled !== false;
  const customDataRows = Array.isArray(body?.customData)
    ? body.customData.map((row) => ({
      key: typeof row?.key === "string" ? row.key : "",
      value: typeof row?.value === "string" ? row.value : "",
    }))
    : [];
  const customData = isDraft
    ? customDataRows.reduce((result, row) => {
      if (row.key.trim()) result[row.key.trim()] = row.value;
      return result;
    }, {})
    : normalizeCampaignData(body?.customData ?? []);
  const sharedImageUrl = normalizeCampaignImageUrl(body?.imageUrl);
  const resolveTarget = (copyLanguage) => {
    if (targetType === "segment") return resolveCampaignTopic(targetType, copyLanguage);
    if (isDraft) return typeof body?.topic === "string" ? body.topic.trim() : "";
    return resolveCampaignTopic(targetType, copyLanguage, body?.topic);
  };
  let variants;

  if (body?.createLanguageCopies === true) {
    if (!isDraft && targetType === "topic") {
      throw requestError(400, "DUPLICATE_TOPIC", "Use language segments for multiple copies or send one copy to a topic.");
    }
    if (!Array.isArray(body.variants)) {
      throw requestError(400, "INVALID_VARIANTS", "Provide English, Hindi, and Tamil campaign copies.");
    }
    const byLanguage = new Map(body.variants.map((variant) => [
      normalizeCampaignLanguage(variant?.language),
      variant,
    ]));
    if (byLanguage.has("all") || byLanguage.size !== body.variants.length) {
      throw requestError(400, "INVALID_VARIANTS", "Each copy needs a distinct supported language.");
    }
    // Preserve existing three-copy groups and include additional authored locales.
    const copyLanguages = [...new Set(["en", "hi", "ta", ...byLanguage.keys()])];
    variants = copyLanguages.map((copyLanguage) => {
      const variant = byLanguage.get(copyLanguage);
      if (!variant && !isDraft) {
        throw requestError(400, "INVALID_VARIANTS", "Provide English, Hindi, and Tamil campaign copies.");
      }
      return {
        language: copyLanguage,
        title: isDraft
          ? typeof variant?.title === "string" ? variant.title.trim() : ""
          : normalizeText(variant.title, `${copyLanguage} title`, MAX_TITLE_LENGTH),
        message: isDraft
          ? typeof variant?.message === "string" ? variant.message.trim() : ""
          : normalizeText(variant.message, `${copyLanguage} body`, MAX_MESSAGE_LENGTH),
        imageUrl: normalizeCampaignImageUrl(variant?.imageUrl) || sharedImageUrl,
        targetTopic: resolveTarget(copyLanguage),
      };
    });
  } else {
    variants = [{
      language,
      title: isDraft
        ? typeof body?.title === "string" ? body.title.trim() : ""
        : normalizeText(body?.title, "Title", MAX_TITLE_LENGTH),
      message: isDraft
        ? typeof body?.message === "string" ? body.message.trim() : ""
        : normalizeText(body?.message, "Body", MAX_MESSAGE_LENGTH),
      imageUrl: sharedImageUrl,
      targetTopic: resolveTarget(language),
    }];
  }
  if (isDraft && !variants.some((variant) => variant.title || variant.message)) {
    throw requestError(400, "DRAFT_CONTENT_REQUIRED", "Enter a title or body before saving this draft.");
  }

  let scheduledAt = null;
  let timeZone = typeof body?.timeZone === "string" && body.timeZone.trim()
    ? body.timeZone.trim()
    : null;
  let scheduledLocal = typeof body?.scheduledLocal === "string"
    ? body.scheduledLocal.slice(0, 40)
    : null;
  if (action === "schedule") {
    const scheduledDate = new Date(body?.scheduledAt);
    if (
      typeof body?.scheduledAt !== "string" ||
      Number.isNaN(scheduledDate.getTime()) ||
      scheduledDate.getTime() < Date.now() + 60 * 1000
    ) {
      throw requestError(
        400,
        "INVALID_SCHEDULE",
        "Choose a schedule time at least one minute in the future.",
      );
    }
    timeZone = timeZone || "Asia/Kolkata";
    if (!validateTimeZone(timeZone)) {
      throw requestError(400, "INVALID_TIME_ZONE", "Choose a valid IANA time zone.");
    }
    scheduledAt = Timestamp.fromDate(scheduledDate);
  } else if (isDraft && typeof body?.scheduledAt === "string") {
    const draftSchedule = new Date(body.scheduledAt);
    if (!Number.isNaN(draftSchedule.getTime())) scheduledAt = Timestamp.fromDate(draftSchedule);
    timeZone = timeZone || "Asia/Kolkata";
  }

  const productionConfirmed = action !== "draft" && body?.confirmedProductionSend === true;
  if (action !== "draft" && !productionConfirmed) {
    throw requestError(
      409,
      "PRODUCTION_CONFIRMATION_REQUIRED",
      "Confirm the campaign audience before publishing or scheduling.",
    );
  }

  return {
    action,
    targetType,
    deliveryType: body?.deliveryType === "scheduled" ? "scheduled" : "immediate",
    notificationName,
    channelId,
    soundEnabled,
    customData,
    customDataRows,
    groupId: typeof body?.groupId === "string" ? body.groupId.trim() : "",
    scheduledAt,
    scheduledLocal,
    timeZone,
    productionConfirmed,
    variants,
  };
}

function validateImageBytes(buffer, mimeType) {
  if (mimeType === "image/jpeg") {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === "image/png") {
    return buffer.length >= 8 &&
      buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mimeType === "image/webp") {
    return buffer.length >= 12 &&
      buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP";
  }
  return false;
}

async function saveImageBytes(bucket, objectName, bytes, mimeType) {
  const downloadToken = crypto.randomUUID();
  await bucket.file(objectName).save(bytes, {
    resumable: false,
    metadata: {
      contentType: mimeType,
      cacheControl: "public, max-age=31536000",
      metadata: { firebaseStorageDownloadTokens: downloadToken },
    },
  });
  return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(objectName)}?alt=media&token=${downloadToken}`;
}

async function uploadNotificationImage(body) {
  const mimeType = body?.mimeType;
  const base64 = body?.base64;
  if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType) || typeof base64 !== "string") {
    throw requestError(400, "INVALID_IMAGE", "Choose a JPEG, PNG, or WebP image.");
  }
  if (base64.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 8) {
    throw requestError(413, "IMAGE_TOO_LARGE", "Notification images must be 5 MB or smaller.");
  }
  const bytes = Buffer.from(base64, "base64");
  if (
    bytes.length === 0 ||
    bytes.length > MAX_IMAGE_BYTES ||
    bytes.toString("base64") !== base64 ||
    !validateImageBytes(bytes, mimeType)
  ) {
    throw requestError(400, "INVALID_IMAGE", "The selected file is not a valid supported image.");
  }

  const bucket = getStorage().bucket();
  const objectName = `push-notifications/${crypto.randomUUID()}`;
  return saveImageBytes(bucket, objectName, bytes, mimeType);
}

async function uploadCampaignImage(image, bucket) {
  return saveImageBytes(
    bucket,
    `notification_campaigns/${crypto.randomUUID()}`,
    image.bytes,
    image.mimeType,
  );
}

async function prepareCampaignImages(parsed, db, dependencies = {}) {
  if (!parsed.variants.some((variant) => variant.imageUrl)) {
    parsed.variants.forEach((variant) => {
      variant.imageSourceHash = null;
    });
    return parsed;
  }

  const bucket = dependencies.bucket || getStorage().bucket();
  let existingDocs = [];
  if (parsed.groupId) {
    const snapshot = await db.collection(NOTIFICATION_COLLECTION)
      .where("groupId", "==", parsed.groupId)
      .get();
    existingDocs = snapshot.docs.filter((doc) => doc.data().campaignType === "console");
    if (existingDocs.length === 0) {
      throw requestError(404, "CAMPAIGN_GROUP_NOT_FOUND", "The campaign group was not found.");
    }
  }

  const existingByLanguage = new Map(
    existingDocs.map((doc) => [String(doc.data().language || "").toLowerCase(), doc.data()]),
  );
  const uploadedImages = new Map();
  for (const variant of parsed.variants) {
    if (!variant.imageUrl) {
      variant.imageSourceHash = null;
      continue;
    }
    const previous = existingByLanguage.get(variant.language);
    if (isFirebaseStorageDownloadUrl(variant.imageUrl, bucket.name)) {
      variant.imageSourceHash = previous?.imageUrl === variant.imageUrl
        ? previous.imageSourceHash || null
        : null;
      continue;
    }

    const sourceHash = crypto.createHash("sha256").update(variant.imageUrl).digest("hex");
    if (
      previous?.imageSourceHash === sourceHash &&
      isFirebaseStorageDownloadUrl(previous.imageUrl, bucket.name)
    ) {
      variant.imageUrl = previous.imageUrl;
      variant.imageSourceHash = sourceHash;
      continue;
    }

    if (uploadedImages.has(sourceHash)) {
      variant.imageUrl = uploadedImages.get(sourceHash);
      variant.imageSourceHash = sourceHash;
      continue;
    }

    const image = await (dependencies.downloadImage || downloadCampaignImage)(
      variant.imageUrl,
      dependencies,
    );
    let downloadUrl;
    try {
      downloadUrl = await (dependencies.uploadImage || uploadCampaignImage)(image, bucket);
    } catch (error) {
      console.error("[Campaigns] Image upload failed:", error.message);
      throw requestError(
        500,
        "IMAGE_UPLOAD_FAILED",
        "The image was validated but could not be uploaded to Firebase Storage.",
      );
    }
    uploadedImages.set(sourceHash, downloadUrl);
    variant.imageUrl = downloadUrl;
    variant.imageSourceHash = sourceHash;
  }
  return parsed;
}

async function translateText(title, message, targetLanguage) {
  const apiKey = process.env.GOOGLE_TRANSLATE_API_KEY;
  if (!apiKey) {
    throw requestError(
      503,
      "TRANSLATION_PROVIDER_NOT_CONFIGURED",
      "Translation is not configured. Add GOOGLE_TRANSLATE_API_KEY to the backend environment.",
    );
  }

  const url = new URL("https://translation.googleapis.com/language/translate/v2");
  url.searchParams.set("key", apiKey);
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      q: [title, message],
      source: "en",
      target: targetLanguage,
      format: "text",
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw requestError(
      502,
      "TRANSLATION_FAILED",
      "The translation provider could not translate this notification.",
    );
  }
  const result = await response.json();
  const translated = result?.data?.translations;
  if (!Array.isArray(translated) || translated.length !== 2) {
    throw requestError(502, "TRANSLATION_FAILED", "The translation provider returned an invalid response.");
  }
  return {
    title: String(translated[0].translatedText || "").trim(),
    message: String(translated[1].translatedText || "").trim(),
  };
}

async function listActiveTokens(audience) {
  const db = getFirestore();
  let query = db.collection(TOKEN_COLLECTION).where("active", "==", true);
  if (!audience.all) query = query.where("role", "in", audience.roles);
  query = query.orderBy(FieldPath.documentId());

  const records = new Map();
  let cursor = null;
  while (true) {
    let pageQuery = query.limit(FCM_BATCH_SIZE);
    if (cursor) pageQuery = pageQuery.startAfter(cursor);
    const page = await pageQuery.get();
    if (page.empty) break;
    for (const doc of page.docs) {
      const value = doc.data();
      if (
        typeof value.fcmToken === "string" &&
        value.fcmToken &&
        SUPPORTED_ROLES.has(value.role)
      ) {
        const key = hashToken(value.fcmToken);
        const previous = records.get(key);
        if (!previous || doc.id === key) records.set(key, { ...value, ref: doc.ref });
      }
    }
    cursor = page.docs[page.docs.length - 1];
    if (page.size < FCM_BATCH_SIZE) break;
  }
  return [...records.values()];
}

function saveInvalidTokens(records, transaction) {
  for (const record of records) {
    transaction.update(record.ref, {
      active: false,
      invalidatedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
}

function createLeaseFields(nowMillis = Date.now(), owner = crypto.randomUUID(), dispatchAttemptId) {
  return {
    leaseOwner: owner,
    leaseExpiresAt: Timestamp.fromMillis(nowMillis + LEASE_DURATION_MS),
    ...(dispatchAttemptId ? { dispatchAttemptId } : {}),
  };
}

function leaseMatches(current, lease) {
  return Boolean(
    current && lease.leaseOwner &&
    current.status === lease.expectedStatus &&
    current.leaseOwner === lease.leaseOwner &&
    (!lease.dispatchAttemptId || current.dispatchAttemptId === lease.dispatchAttemptId),
  );
}

function assertNotificationLease(snapshot, leaseOwner) {
  const current = snapshot.data();
  if (!leaseMatches(current, { expectedStatus: "Processing", leaseOwner }) ||
      !(current.leaseExpiresAt?.toMillis?.() > Date.now())) {
    throw requestError(409, "STALE_LEASE", "Notification lease expired or was reclaimed before delivery completed.");
  }
}

async function persistNotificationResult(db, ref, leaseOwner, update) {
  return db.runTransaction(async (transaction) => {
    assertNotificationLease(await transaction.get(ref), leaseOwner);
    transaction.update(ref, update);
  });
}

async function persistLeaseFailure(db, ref, lease, update) {
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists || !leaseMatches(snapshot.data(), lease)) return false;
    transaction.update(ref, update);
    return true;
  });
}

async function settleConsoleDeliveries(db, campaignDocs, deliverFn, dependencies, { returnUnconfirmed = false } = {}) {
  const outcomes = await Promise.allSettled(
    campaignDocs.map(async ({ ref, data }) => deliverFn(ref.id, data, dependencies)),
  );
  let firstError = null;
  for (let index = 0; index < outcomes.length; index += 1) {
    const outcome = outcomes[index];
    if (outcome.status === "fulfilled") continue;
    const error = outcome.reason;
    const { ref, data } = campaignDocs[index];
    const errorMessage = String(error?.message || "Campaign send failed").slice(0, 500);
    try {
      const recorded = await persistLeaseFailure(
        db,
        ref,
        {
          expectedStatus: "sending",
          leaseOwner: data.leaseOwner,
          dispatchAttemptId: data.dispatchAttemptId,
        },
        {
          status: error?.code === "RECEIPT_UNCONFIRMED" ? "unconfirmed" : "failed",
          errorMessage,
          lastError: errorMessage,
          completedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
          nextAttemptAt: null,
          leaseOwner: null,
          leaseExpiresAt: null,
        },
      );
      // A durable unconfirmed result is reportable without replaying the send.
      // Never acknowledge another attempt's receipt or a failed write.
      if (returnUnconfirmed && recorded && error?.code === "RECEIPT_UNCONFIRMED") continue;
    } catch (persistError) {
      console.error(`[Campaigns] Could not persist failure for ${ref.id}:`, persistError.message);
    }
    if (!firstError) firstError = error;
  }
  if (firstError) throw firstError;
}

async function deliverNotification(notificationId, notificationData, dependencies = {}) {
  if (needsProductionSendConfirmation(notificationData)) {
    throw requestError(
      409,
      "PRODUCTION_CONFIRMATION_REQUIRED",
      "Confirm the notification audience before sending this notification.",
    );
  }
  const db = dependencies.db || getFirestore();
  const notificationRef = db.collection(NOTIFICATION_COLLECTION).doc(notificationId);
  const leaseOwner = notificationData.leaseOwner || null;
  assertNotificationLease(await notificationRef.get(), leaseOwner);
  let tokens;
  try {
    tokens = await (dependencies.listActiveTokens || listActiveTokens)(notificationData.audience);
  } catch {
    // Only this failure is known to precede every FCM call.
    assertNotificationLease(await notificationRef.get(), leaseOwner);
    throw requestError(503, "TOKEN_LOOKUP_FAILED", "Registered device lookup failed before dispatch.");
  }
  if (tokens.length === 0) {
    const result = {
      targetCount: 0,
      acceptedCount: 0,
      failedCount: 0,
      error: "No active registered tokens matched the selected audience.",
      errorCodes: {},
    };
    await persistNotificationResult(db, notificationRef, leaseOwner, {
      status: "Failed",
      result,
      targetCount: 0,
      acceptedCount: 0,
      failedCount: 0,
      sendsCount: 0,
      failureCount: 0,
      successCount: 0,
      estimatedAudience: null,
      lastError: result.error,
      completedAt: FieldValue.serverTimestamp(),
      sentAt: null,
      updatedAt: FieldValue.serverTimestamp(),
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    return { status: "Failed", ...result };
  }

  const grouped = new Map();
  for (const tokenRecord of tokens) {
    const language = SUPPORTED_LANGUAGES.has(tokenRecord.preferredLanguage)
      ? tokenRecord.preferredLanguage
      : "en";
    const groupKey = `${tokenRecord.role}:${language}`;
    if (!grouped.has(groupKey)) grouped.set(groupKey, []);
    grouped.get(groupKey).push({ ...tokenRecord, language });
  }

  let acceptedCount = 0;
  let failedCount = 0;
  const deliveryBatches = [];
  let batchNumber = 0;
  let uncertain = false;

  batches: for (const [groupKey, group] of grouped.entries()) {
    const [role, language] = groupKey.split(":");
    const localized = getLocalizedCopy(notificationData.translations, language);
    for (let offset = 0; offset < group.length; offset += FCM_BATCH_SIZE) {
      assertNotificationLease(await notificationRef.get(), leaseOwner);
      const current = group.slice(offset, offset + FCM_BATCH_SIZE);
      const data = {
        notification_id: notificationId,
        notificationId,
        title: localized.title,
        body: localized.message,
      };
      if (notificationData.imageUrl) data.image_url = notificationData.imageUrl;

      const message = {
        tokens: current.map((record) => record.fcmToken),
        notification: {
          title: localized.title,
          body: localized.message,
          ...(notificationData.imageUrl ? { imageUrl: notificationData.imageUrl } : {}),
        },
        data,
        android: {
          priority: "high",
          notification: {
            channelId: "iherd_updates",
            priority: "high",
            sound: "default",
            ...(notificationData.imageUrl ? { imageUrl: notificationData.imageUrl } : {}),
          },
        },
      };

      let sendResponse;
      try {
        sendResponse = await (dependencies.messaging || getMessaging()).sendEachForMulticast(message);
        if (sendResponse.responses.length !== current.length) throw new Error("Incomplete FCM response");
      } catch {
        assertNotificationLease(await notificationRef.get(), leaseOwner);
        // Preserve known receipts from earlier batches. No automatic replay.
        uncertain = true;
        break batches;
      }
      const errorCodes = {};
      const invalidTokens = [];
      let acceptedInBatch = 0;
      let failedInBatch = 0;
      sendResponse.responses.forEach((result, index) => {
        if (result.success) {
          acceptedInBatch += 1;
          return;
        }
        const code = result.error?.code || "messaging/unknown-error";
        if (isInvalidFcmTokenError(code) || isDefiniteFcmRejection(code)) failedInBatch += 1;
        else uncertain = true;
        errorCodes[code] = (errorCodes[code] || 0) + 1;
        if (isInvalidFcmTokenError(code)) invalidTokens.push(current[index]);
      });

      acceptedCount += acceptedInBatch;
      failedCount += failedInBatch;

      const batchId = `${role}_${language}_${String(batchNumber).padStart(4, "0")}`;
      const batchResult = {
        role,
        language,
        targetCount: current.length,
        acceptedCount: acceptedInBatch,
        failedCount: failedInBatch,
        errorCodes,
        invalidatedTokenCount: invalidTokens.length,
      };
      deliveryBatches.push(batchResult);
      // FCM is outside transactions. A transaction retry must only repeat writes.
      // Chunk invalidations so even 500 rejected tokens fit the write budget.
      for (let i = 0; i < invalidTokens.length; i += 450) {
        await db.runTransaction(async tx => {
          assertNotificationLease(await tx.get(notificationRef), leaseOwner);
          await (dependencies.saveInvalidTokens || saveInvalidTokens)(invalidTokens.slice(i, i + 450), tx);
        });
      }
      await db.runTransaction(async tx => {
        assertNotificationLease(await tx.get(notificationRef), leaseOwner);
        tx.set(notificationRef.collection(DELIVERY_RESULTS_COLLECTION).doc(batchId), {
          ...batchResult,
          messageIds: sendResponse.responses.filter(r => r.success && r.messageId).map(r => r.messageId),
          createdAt: FieldValue.serverTimestamp(),
        });
        // Keep long-running multicast deliveries recoverable between batches.
        tx.update(notificationRef, { leaseExpiresAt: Timestamp.fromMillis(Date.now() + LEASE_DURATION_MS) });
      });
      batchNumber += 1;
      if (uncertain) break batches;
    }
  }

  const status = uncertain ? "unconfirmed" : classifySendResult(acceptedCount, failedCount);
  const result = {
    targetCount: tokens.length,
    acceptedCount,
    failedCount,
    errorCodes: deliveryBatches.reduce((all, batch) => {
      for (const [code, count] of Object.entries(batch.errorCodes)) {
        all[code] = (all[code] || 0) + count;
      }
      return all;
    }, {}),
    deliveryBatches,
    acceptedMeansFcmAcceptedNotDeviceDelivery: true,
  };

  await persistNotificationResult(db, notificationRef, leaseOwner, {
    status,
    result,
    targetCount: tokens.length,
    acceptedCount,
    failedCount,
    sendsCount: acceptedCount,
    successCount: acceptedCount,
    failureCount: failedCount,
    estimatedAudience: null,
    sentAt: acceptedCount > 0 ? FieldValue.serverTimestamp() : null,
    completedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    lastError: uncertain ? "Batch acceptance uncertain. Check results before resending."
      : failedCount ? "FCM rejected one or more tokens. Review batch errors." : null,
    nextAttemptAt: null,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  return { status, ...result };
}

async function createNotification(body, admin, db = getFirestore()) {
  const parsed = getNotificationBody(body);
  const deliveryType = body?.deliveryType;
  if (deliveryType !== "immediate" && deliveryType !== "scheduled") {
    throw requestError(400, "INVALID_DELIVERY_TYPE", "Choose immediate or scheduled delivery.");
  }
  const confirmedProductionSend = deliveryType === "scheduled" && body?.confirmedProductionSend === true;
  if (
    deliveryType === "scheduled" &&
    needsProductionSendConfirmation({
      audience: parsed.audience,
      confirmedProductionSend,
    })
  ) {
    throw requestError(
      409,
      "PRODUCTION_CONFIRMATION_REQUIRED",
      "Confirm the notification audience before scheduling this notification.",
    );
  }

  let scheduledAt = null;
  let timeZone = null;
  let scheduledLocal = null;
  if (deliveryType === "scheduled") {
    const scheduledDate = new Date(body?.scheduledAt);
    if (
      typeof body?.scheduledAt !== "string" ||
      Number.isNaN(scheduledDate.getTime()) ||
      scheduledDate.getTime() <= Date.now()
    ) {
      throw requestError(400, "INVALID_SCHEDULE", "Choose a valid future schedule date and time.");
    }
    if (!validateTimeZone(body?.timeZone)) {
      throw requestError(400, "INVALID_TIME_ZONE", "Choose a valid IANA time zone.");
    }
    scheduledAt = Timestamp.fromDate(scheduledDate);
    timeZone = body.timeZone.trim();
    scheduledLocal = typeof body.scheduledLocal === "string"
      ? body.scheduledLocal.slice(0, 40)
      : null;
  }

  const ref = db.collection(NOTIFICATION_COLLECTION).doc();
  const timestamp = FieldValue.serverTimestamp();
  const data = {
    notificationId: ref.id,
    title: parsed.title,
    message: parsed.message,
    audience: parsed.audience,
    confirmedProductionSend,
    translations: parsed.translations,
    imageUrl: parsed.imageUrl,
    deliveryType,
    scheduledAt,
    scheduledLocal,
    timeZone,
    status: deliveryType === "scheduled" ? "Scheduled" : "Draft",
    createdBy: {
      uid: admin.uid,
      email: admin.email || "",
    },
    createdAt: timestamp,
    updatedAt: timestamp,
    nextAttemptAt: scheduledAt,
    attemptCount: 0,
    targetCount: 0,
    acceptedCount: 0,
    failedCount: 0,
    sentAt: null,
    completedAt: null,
    lastError: null,
  };
  await ref.create(data);
  return serializeNotification(ref.id, { ...data, createdAt: new Date(), updatedAt: new Date() });
}

// Registrations describe installations, never membership or delivery.
function registrationStats(documents, profileLanguages = new Map()) {
  const byRole = Object.fromEntries([...SUPPORTED_ROLES].map(role => [role, 0]));
  const byLanguage = Object.fromEntries([...SUPPORTED_LANGUAGES, "und"].map(lang => [lang, 0]));
  const unique = new Map();
  for (const doc of documents) {
    const data = doc.data();
    if (data.active !== true || !data.userId || !validDeviceToken(data.fcmToken) ||
        !SUPPORTED_ROLES.has(data.role)) continue;
    const key = hashToken(data.fcmToken);
    if (!unique.has(key) || doc.id === key) unique.set(key, data);
  }
  for (const data of unique.values()) {
    byRole[data.role]++;
    const language = profileLanguages.get(data.userId) || deviceLanguage(data.preferredLanguage);
    byLanguage[language || "und"]++;
  }
  const registeredAccounts = new Set(Array.from(unique.values(), device => device.userId)).size;
  return { active: unique.size, registeredAccounts, byRole, byLanguage };
}

// Read current preferences without changing device registrations or FCM topics.
async function reportRegistrationStats(db, documents) {
  const ids = new Set();
  for (const doc of documents) {
    const { userId } = doc.data();
    if (typeof userId === "string" && userId && !userId.includes("/") &&
        userId !== "." && userId !== "..") ids.add(userId);
  }
  const languages = new Map();
  const users = db.collection("users");
  const keys = [...ids];
  for (let i = 0; i < keys.length; i += 200) {
    const refs = keys.slice(i, i + 200).map(id => users.doc(id));
    const profiles = await db.getAll(...refs, { fieldMask: ["language"] });
    for (const profile of profiles) {
      const code = deviceLanguage(profile.data()?.language);
      if (code) languages.set(profile.id, code);
    }
  }
  return registrationStats(documents, languages);
}

function createCampaignFcmMessage(id, campaign) {
  const data = {
    notification_id: id,
    title: campaign.title,
    body: campaign.message,
    ...campaign.customData,
  };
  if (campaign.imageUrl) data.image_url = campaign.imageUrl;
  const notification = {
    title: campaign.title,
    body: campaign.message,
    ...(campaign.imageUrl ? { imageUrl: campaign.imageUrl } : {}),
  };
  const androidNotification = {
    channelId: campaign.channelId || "iherd_updates",
    priority: "high",
    ...(campaign.soundEnabled === false ? {} : { sound: "default" }),
    ...(campaign.imageUrl ? { imageUrl: campaign.imageUrl } : {}),
  };
  return {
    topic: campaign.targetTopic,
    fcmOptions: { analyticsLabel: `ih_${hashToken(id).slice(0, 20)}` },
    notification,
    data: Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, String(value)]),
    ),
    android: {
      priority: "high",
      notification: androidNotification,
    },
  };
}

function isDefiniteFcmRejection(code) {
  return /^messaging\/(invalid-|mismatched-|authentication-error|third-party-auth-error|payload-size-limit-exceeded|topics-message-rate-exceeded|message-rate-exceeded)/.test(code || "");
}

async function deliverCampaign(notificationId, campaignData, dependencies = {}) {
  if (campaignData.confirmedProductionSend !== true) {
    throw requestError(409, "CONFIRMATION_REQUIRED", "Confirm the campaign audience before sending.");
  }
  const db = dependencies.db || getFirestore();
  const ref = db.collection(NOTIFICATION_COLLECTION).doc(notificationId);
  const message = createCampaignFcmMessage(notificationId, campaignData);
  // The Admin SDK does not return a topic subscriber count.
  const estimatedAudience = null;
  let status = "sent";
  let fcmMessageId = null;
  let errorMessage = null;
  try {
    fcmMessageId = await (dependencies.messaging || getMessaging()).send(message);
    if (!fcmMessageId) throw new Error("FCM returned no message ID.");
  } catch (error) {
    // A transport error can occur after FCM commits a fanout. Never replay it.
    const rejected = isDefiniteFcmRejection(error.code);
    status = rejected ? "failed" : "unconfirmed";
    errorMessage = String(error.message || "FCM send failed").slice(0, 500);
    if (!rejected) errorMessage = "FCM acceptance unknown. Verify before resending. " + errorMessage;
  }
  const timestamp = FieldValue.serverTimestamp();
  const result = {
    status, fcmMessageId, estimatedAudience, errorMessage, lastError: errorMessage,
    analyticsLabel: message.fcmOptions.analyticsLabel,
    rawFcmJson: message,
    sendsCount: null, successCount: null, impressionsCount: null,
    failureCount: status === "failed" ? 1 : 0,
    sentAt: fcmMessageId ? timestamp : null,
    completedAt: timestamp, updatedAt: timestamp,
    nextAttemptAt: null, leaseOwner: null, leaseExpiresAt: null,
  };
  async function saveReceipt() {
    if (!campaignData.dispatchAttemptId) return ref.update(result);
    return db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      if (current?.status !== "sending" ||
          current.leaseOwner !== campaignData.leaseOwner ||
          current.dispatchAttemptId !== campaignData.dispatchAttemptId) {
        throw new Error("Dispatch claim changed");
      }
      tx.update(ref, result);
    });
  }
  // Retry only the receipt write. A write failure is not an FCM rejection.
  try {
    await saveReceipt();
  } catch {
    try {
      await saveReceipt();
    } catch {
      console.error("[Campaigns] Receipt persistence failed", notificationId, status, fcmMessageId);
      throw requestError(503, "RECEIPT_UNCONFIRMED",
        "Campaign receipt could not be saved. Check FCM before resending.");
    }
  }
  return result;
}

function buildCampaignDocument(parsed, variant, ref, groupId, admin, timestamp, existing = {}) {
  const status = parsed.action === "draft"
    ? "draft"
    : parsed.action === "schedule"
      ? "scheduled"
      : "sending";
  const deliveryType = parsed.action === "schedule" ||
    (parsed.action === "draft" && parsed.deliveryType === "scheduled")
    ? "scheduled"
    : "immediate";
  const sending = status === "sending";
  const lease = sending
    ? createLeaseFields(Date.now(), undefined, crypto.randomUUID())
    : { leaseOwner: null, leaseExpiresAt: null, dispatchAttemptId: null };
  return {
    ...existing,
    campaignType: "console",
    notificationId: ref.id,
    groupId,
    language: variant.language,
    title: variant.title,
    message: variant.message,
    notificationName: parsed.notificationName,
    imageUrl: variant.imageUrl,
    imageSourceHash: variant.imageSourceHash === undefined
      ? existing.imageSourceHash || null
      : variant.imageSourceHash,
    targetType: parsed.targetType,
    targetTopic: variant.targetTopic,
    audience: parsed.targetType === "segment"
      ? { all: true, roles: [] }
      : { all: false, roles: [] },
    translations: {
      [variant.language]: { title: variant.title, message: variant.message },
    },
    deliveryType,
    status,
    scheduledAt: parsed.scheduledAt,
    scheduledLocal: parsed.scheduledLocal,
    timeZone: parsed.timeZone,
    channelId: parsed.channelId,
    soundEnabled: parsed.soundEnabled,
    customData: parsed.customData,
    customDataRows: parsed.customDataRows,
    confirmedProductionSend: parsed.productionConfirmed,
    createdBy: existing.createdBy || { uid: admin.uid, email: admin.email || "" },
    createdAt: existing.createdAt || timestamp,
    updatedAt: timestamp,
    nextAttemptAt: parsed.action === "schedule" ? parsed.scheduledAt : null,
    attemptCount: Number(existing.attemptCount) || 0,
    sendsCount: parsed.action === "publish" ? null : existing.sendsCount ?? null,
    successCount: parsed.action === "publish" ? null : existing.successCount ?? null,
    failureCount: parsed.action === "publish" ? 0 : existing.failureCount ?? 0,
    estimatedAudience: parsed.action === "publish" ? null : existing.estimatedAudience ?? null,
    // FCM does not report impressions; a future BigQuery export is required for that metric.
    impressionsCount: existing.impressionsCount ?? null,
    fcmMessageId: parsed.action === "publish" ? null : existing.fcmMessageId ?? null,
    rawFcmJson: parsed.action === "publish" ? null : existing.rawFcmJson ?? null,
    sentAt: parsed.action === "publish" ? null : existing.sentAt ?? null,
    completedAt: parsed.action === "publish" ? null : existing.completedAt ?? null,
    lastError: parsed.action === "publish" ? null : existing.lastError ?? null,
    errorMessage: parsed.action === "publish" ? null : existing.errorMessage ?? null,
    processingStartedAt: sending ? timestamp : existing.processingStartedAt ?? null,
    ...lease,
  };
}

async function updateCampaignGroup(parsed, admin, db, timestamp) {
  const groupId = parsed.groupId;
  const collection = db.collection(NOTIFICATION_COLLECTION);
  const campaignDocs = await db.runTransaction(async (transaction) => {
    const docs = [];
    const snapshot = await transaction.get(collection.where("groupId", "==", groupId));
    const existingDocs = snapshot.docs.filter((doc) => doc.data().campaignType === "console");
    if (existingDocs.length === 0) {
      throw requestError(404, "CAMPAIGN_GROUP_NOT_FOUND", "The campaign group was not found.");
    }

    const allowedStatuses = parsed.action === "publish"
      ? new Set(["draft"])
      : new Set(["draft", "scheduled"]);
    if (existingDocs.some((doc) => !allowedStatuses.has(String(doc.data().status).toLowerCase()))) {
      throw requestError(409, "CAMPAIGN_NOT_EDITABLE", "This campaign can no longer be edited.");
    }


    const unusedDocs = [...existingDocs];
    const assigned = parsed.variants.map((variant) => {
      const exactIndex = unusedDocs.findIndex(
        (doc) => String(doc.data().language || "").toLowerCase() === variant.language,
      );
      if (exactIndex >= 0) return unusedDocs.splice(exactIndex, 1)[0];
      return unusedDocs.length ? unusedDocs.shift() : null;
    });

    parsed.variants.forEach((variant, index) => {
      const existingDoc = assigned[index];
      const ref = existingDoc?.ref || collection.doc();
      const data = buildCampaignDocument(
        parsed,
        variant,
        ref,
        groupId,
        admin,
        timestamp,
        existingDoc?.data() || {},
      );
      if (existingDoc) transaction.update(ref, data);
      else transaction.create(ref, data);
      docs.push({ ref, data });
    });
    unusedDocs.forEach((doc) => transaction.delete(doc.ref));
    return docs;
  });
  return { groupId, campaignRefs: campaignDocs.map((doc) => doc.ref), campaignDocs };
}

// Atomic batch.create on the first variant arbitrates concurrent submissions.
// Never resend on an ambiguous HTTP retry, even when the original receipt is lost.
function submissionRef(collection, admin, requestId) {
  if (requestId == null) return collection.doc(); // Legacy clients
  if (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(requestId)) {
    throw requestError(400, "INVALID_REQUEST_ID", "Invalid campaign submission identifier.");
  }
  return collection.doc(hashToken(JSON.stringify([admin.uid, requestId])));
}

async function commitSubmission(batch) {
  try {
    await batch.commit();
  } catch (error) {
    if (error.code === 6 || error.code === "already-exists") {
      throw requestError(409, "DUPLICATE_SUBMISSION", "Submission already recorded. Check campaign history before retrying.");
    }
    throw error;
  }
}

async function createCampaigns(body, admin, dependencies = {}) {
  const parsed = normalizeCampaignInput(body);
  const db = dependencies.db || getFirestore();
  await prepareCampaignImages(parsed, db, dependencies);
  const timestamp = dependencies.serverTimestamp || FieldValue.serverTimestamp();
  const groupId = parsed.groupId || crypto.randomUUID();
  let campaignRefs;
  let campaignDocs;

  if (parsed.groupId) {
    const updated = await updateCampaignGroup(parsed, admin, db, timestamp);
    campaignRefs = updated.campaignRefs;
    campaignDocs = updated.campaignDocs;
  } else {
    const collection = db.collection(NOTIFICATION_COLLECTION);
    campaignRefs = parsed.variants.map((_, i) =>
      i === 0 ? submissionRef(collection, admin, body.requestId) : collection.doc());
    campaignDocs = parsed.variants.map((variant, index) => ({
      ref: campaignRefs[index],
      data: buildCampaignDocument(parsed, variant, campaignRefs[index], groupId, admin, timestamp),
    }));
    const batch = db.batch();
    campaignDocs.forEach(({ ref, data }) => batch.create(ref, data));
    await commitSubmission(batch);
  }

  if (parsed.action === "publish") {
    await settleConsoleDeliveries(
      db,
      campaignDocs,
      dependencies.deliverCampaign || deliverCampaign,
      dependencies,
      { returnUnconfirmed: true },
    );
  }

  const snapshots = await Promise.all(campaignRefs.map((ref) => ref.get()));
  return {
    groupId,
    campaigns: snapshots.map((snapshot) =>
      serializeCampaign(snapshot.id, snapshot.data()),
    ),
  };
}

async function sendTestCampaign(body, dependencies = {}) {
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (!validDeviceToken(token)) {
    throw requestError(400, "INVALID_TOKEN", "Enter a valid single FCM registration token.");
  }
  const title = normalizeText(body?.title, "Title", MAX_TITLE_LENGTH);
  const messageText = normalizeText(body?.message, "Body", MAX_MESSAGE_LENGTH);
  const imageUrl = normalizeCampaignImageUrl(body?.imageUrl);
  const imageVariant = { imageUrl };
  await prepareCampaignImages({ groupId: "", variants: [imageVariant] }, null, dependencies);
  const campaignData = normalizeCampaignData(body?.customData ?? []);
  const campaign = {
    title,
    message: messageText,
    imageUrl: imageVariant.imageUrl,
    channelId: body?.channelId || "iherd_updates",
    soundEnabled: body?.soundEnabled !== false,
    customData: campaignData,
  };
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(campaign.channelId)) {
    throw requestError(400, "INVALID_CHANNEL", "The Android notification channel is invalid.");
  }

  const messagePayload = createCampaignFcmMessage("test", {
    ...campaign,
    targetTopic: undefined,
  });
  delete messagePayload.topic;
  messagePayload.tokens = [token];
  const response = await getMessaging().sendEachForMulticast(messagePayload);
  return {
    successCount: response.successCount,
    failureCount: response.failureCount,
    messageId: response.responses.find((result) => result.success)?.messageId || null,
    error: response.responses.find((result) => !result.success)?.error?.message || null,
  };
}

async function duplicateCampaign(
  notificationId,
  admin,
  sendAgain = false,
  productionConfirmed = false,
  db = getFirestore(),
  dependencies = {},
) {
  const originalRef = db.collection(NOTIFICATION_COLLECTION).doc(notificationId);
  const snapshot = await originalRef.get();
  if (!snapshot.exists) throw requestError(404, "NOT_FOUND", "Campaign was not found.");
  const original = snapshot.data();
  const isConsoleCampaign = original.campaignType === "console";
  const groupSnapshot = isConsoleCampaign && original.groupId
    ? await db.collection(NOTIFICATION_COLLECTION).where("groupId", "==", original.groupId).get()
    : null;
  const sources = groupSnapshot?.docs.length
    ? groupSnapshot.docs
      .map((doc) => ({ id: doc.id, data: doc.data() }))
      .sort((left, right) => [...SUPPORTED_LANGUAGES].indexOf(left.data.language) -
        [...SUPPORTED_LANGUAGES].indexOf(right.data.language))
    : [{ id: snapshot.id, data: original }];
  if (sendAgain && isConsoleCampaign &&
      new Set(sources.map(({ data }) => data.targetTopic)).size !== sources.length) {
    throw requestError(409, "DUPLICATE_TOPIC", "This group targets the same topic more than once.");
  }
  if (sendAgain && sources.some(({ data }) =>
    ["sending", "Processing", "scheduled", "Scheduled", "unconfirmed"].includes(data.status))) {
    throw requestError(409, "SEND_NOT_ALLOWED", "Review the campaign group before starting another send.");
  }
  if (sendAgain && sources.some(({ data }) => needsProductionSendConfirmation({
    ...data,
    confirmedProductionSend: productionConfirmed,
  }))) {
    throw requestError(
      409,
      "PRODUCTION_CONFIRMATION_REQUIRED",
      "Confirm the entire campaign audience before sending again.",
    );
  }

  const groupId = crypto.randomUUID();
  const timestamp = FieldValue.serverTimestamp();
  const copies = sources.map(({ data }, i) => {
    const ref = submissionRef(db.collection(NOTIFICATION_COLLECTION), admin,
      i === 0 && sendAgain ? dependencies.requestId : undefined);
    const lease = sendAgain
      ? createLeaseFields(Date.now(), undefined, isConsoleCampaign ? crypto.randomUUID() : undefined)
      : { leaseOwner: null, leaseExpiresAt: null };
    return {
      ref,
      data: {
        ...data,
        campaignType: data.campaignType || "legacy",
        notificationId: ref.id,
        groupId,
        confirmedProductionSend: productionConfirmed,
        status: isConsoleCampaign
          ? sendAgain ? "sending" : "draft"
          : sendAgain ? "Processing" : "Draft",
        deliveryType: "immediate",
        scheduledAt: null,
        scheduledLocal: null,
        nextAttemptAt: null,
        sendsCount: null,
        successCount: null,
        failureCount: 0,
        estimatedAudience: null,
        impressionsCount: null,
        fcmMessageId: null,
        rawFcmJson: null,
        analyticsLabel: null,
        dispatchAttemptId: null,
        sentAt: null,
        completedAt: null,
        cancelledAt: null,
        attemptCount: 0,
        lastError: null,
        errorMessage: null,
        processingStartedAt: sendAgain ? timestamp : null,
        ...lease,
        createdBy: { uid: admin.uid, email: admin.email || "" },
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    };
  });
  const batch = db.batch();
  copies.forEach(({ ref, data }) => batch.create(ref, data));
  await commitSubmission(batch);
  if (sendAgain) {
    if (isConsoleCampaign) {
      await settleConsoleDeliveries(
        db,
        copies,
        dependencies.deliverCampaign || deliverCampaign,
        { db, ...dependencies },
      );
    } else {
      await Promise.all(copies.map(({ ref, data }) =>
        (dependencies.deliverNotification || deliverNotification)(ref.id, data, { db, ...dependencies }),
      ));
    }
  }
  const saved = await Promise.all(copies.map(({ ref }) => ref.get()));
  return {
    ...serializeCampaign(copies[0].ref.id, saved[0].data()),
    copyStatuses: saved.map((snapshot) => snapshot.data().status),
  };
}

async function deleteCampaign(notificationId, db = getFirestore()) {
  const ref = db.collection(NOTIFICATION_COLLECTION).doc(notificationId);
  const snapshot = await ref.get();
  if (!snapshot.exists) throw requestError(404, "NOT_FOUND", "Campaign was not found.");
  const original = snapshot.data();
  const groupSnapshot = original.campaignType === "console" && original.groupId
    ? await db.collection(NOTIFICATION_COLLECTION).where("groupId", "==", original.groupId).get()
    : null;
  const campaignRefs = groupSnapshot?.docs.length
    ? groupSnapshot.docs.map((doc) => ({ id: doc.id, ref: doc.ref, data: doc.data() }))
    : [{ id: snapshot.id, ref, data: original }];
  if (campaignRefs.some(({ data }) => ["Processing", "sending"].includes(data.status))) {
    throw requestError(409, "CAMPAIGN_SENDING", "A sending campaign cannot be deleted.");
  }
  const resultSnapshots = await Promise.all(campaignRefs.map(({ ref: campaignRef }) =>
    campaignRef.collection(DELIVERY_RESULTS_COLLECTION).get(),
  ));
  const resultRefs = resultSnapshots.flatMap((results) => results.docs.map((doc) => doc.ref));
  for (let offset = 0; offset < resultRefs.length; offset += 450) {
    const batch = db.batch();
    for (const resultRef of resultRefs.slice(offset, offset + 450)) batch.delete(resultRef);
    await batch.commit();
  }
  const batch = db.batch();
  campaignRefs.forEach(({ ref: campaignRef }) => batch.delete(campaignRef));
  await batch.commit();
}

async function cancelCampaign(notificationId, db = getFirestore()) {
  const ref = db.collection(NOTIFICATION_COLLECTION).doc(notificationId);
  const notification = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) {
      throw requestError(404, "NOT_FOUND", "Campaign was not found.");
    }
    const data = snapshot.data();
    if (!["Scheduled", "scheduled"].includes(data.status)) {
      throw requestError(409, "INVALID_STATUS", "Only scheduled campaigns can be cancelled.");
    }
    const siblings = data.campaignType === "console" && data.groupId
      ? await transaction.get(
        db.collection(NOTIFICATION_COLLECTION).where("groupId", "==", data.groupId),
      )
      : null;
    const targets = siblings
      ? siblings.docs.filter((doc) => doc.data().status === "scheduled")
      : [{ ref, data: () => data }];
    const status = data.status === "scheduled" ? "cancelled" : "Cancelled";
    const timestamp = FieldValue.serverTimestamp();
    targets.forEach((target) => {
      transaction.update(target.ref, {
        status: target.data().status === "scheduled" ? "cancelled" : "Cancelled",
        cancelledAt: timestamp,
        updatedAt: timestamp,
        nextAttemptAt: null,
      });
    });
    return { ...data, status };
  });
  return serializeCampaign(notificationId, {
    ...notification,
    cancelledAt: new Date(),
  });
}

async function beginImmediateSend(notificationId, productionConfirmed = false, db = getFirestore()) {
  const ref = db.collection(NOTIFICATION_COLLECTION).doc(notificationId);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw requestError(404, "NOT_FOUND", "Notification was not found.");
    const data = snapshot.data();
    if (
      needsProductionSendConfirmation({
        ...data,
        confirmedProductionSend: productionConfirmed,
      })
    ) {
      throw requestError(
        409,
        "PRODUCTION_CONFIRMATION_REQUIRED",
        "Confirm the notification audience before sending this notification.",
      );
    }
    if (data.deliveryType !== "immediate" || data.status !== "Draft") {
      throw requestError(409, "INVALID_STATUS", "Only an unsent immediate notification can be sent.");
    }
    const lease = createLeaseFields();
    transaction.update(ref, {
      status: "Processing",
      confirmedProductionSend: productionConfirmed,
      attemptCount: FieldValue.increment(1),
      processingStartedAt: FieldValue.serverTimestamp(),
      ...lease,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { ...data, status: "Processing", confirmedProductionSend: productionConfirmed, ...lease };
  });
}

// Keep the indexed path fast. During index creation, narrow by status first
// and apply the same cutoff and ordering before limiting the candidate list.
async function dueDocuments(collection, status, field, cutoff, limit, logger = console) {
  const byStatus = collection.where("status", "==", status);
  try {
    return await byStatus.where(field, "<=", cutoff).orderBy(field, "asc").limit(limit).get();
  } catch (error) {
    if (error.code !== 9 || !/requires an index/i.test(error.message)) throw error;
    logger.warn?.(`[Scheduler] Missing status + ${field} index for ${status}. Using status scan.`, error.message);
    const snapshot = await byStatus.get();
    const dueTime = (doc) => doc.data()[field]?.toMillis?.() ?? Infinity;
    const docs = snapshot.docs
      .filter((doc) => dueTime(doc) <= cutoff.toMillis())
      .sort((a, b) => dueTime(a) - dueTime(b))
      .slice(0, limit);
    return { docs };
  }
}

async function runDueCampaigns(limit = 50, dependencies = {}) {
  requireLocalSchedulerEnabled();
  return processDueCampaigns(limit, dependencies);
}

// Private workers are reached only through the local guard or authenticated HTTP handler.
async function processDueCampaigns(limit, dependencies) {
  const db = dependencies.db || getFirestore();
  const now = dependencies.now || Timestamp.now();
  const collection = db.collection(NOTIFICATION_COLLECTION);
  const stuckBefore = Timestamp.fromMillis(now.toMillis() - LEASE_DURATION_MS);
  let scheduled;
  let stuck;
  try {
    [scheduled, stuck] = await Promise.all([
      dueDocuments(collection, "scheduled", "scheduledAt", now, limit, dependencies.logger),
      dueDocuments(collection, "sending", "updatedAt", stuckBefore, limit, dependencies.logger),
    ]);
  } catch (error) {
    const indexLink = String(error.message || "").match(/https:\/\/console\.firebase\.google\.com\/\S+/)?.[0];
    (dependencies.logger || console).error(
      "[CampaignScheduler] Firestore due-query failed.",
      error.message,
      indexLink ? `Create the required index: ${indexLink}` : "",
    );
    throw error;
  }
  const candidates = new Map();
  for (const doc of [...scheduled.docs, ...stuck.docs]) {
    candidates.set(doc.id, { id: doc.id, ref: doc.ref, data: doc.data() });
  }

  const owner = crypto.randomUUID();
  const selectedCandidates = [...candidates.values()].slice(0, limit);
  const result = await processCampaignCandidates(selectedCandidates, {
    now: now.toMillis(),
    logger: dependencies.logger || console,
    claim: async (candidate, claimTime) => db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(candidate.ref);
      if (!snapshot.exists) return { type: "skipped" };
      const data = snapshot.data();
      if (needsProductionSendConfirmation(data)) return { type: "skipped" };
      const timestamp = Timestamp.fromMillis(claimTime);
      if (data.status === "scheduled") {
        if (!(data.scheduledAt instanceof Timestamp)) {
          const errorMessage = "scheduledAt must be a Firestore Timestamp.";
          transaction.update(candidate.ref, {
            status: "failed",
            errorMessage,
            lastError: errorMessage,
            completedAt: timestamp,
            updatedAt: timestamp,
            nextAttemptAt: null,
            leaseOwner: null,
            leaseExpiresAt: null,
          });
          return { type: "missed", errorMessage };
        }
        const scheduledMillis = data.scheduledAt.toMillis();
        if (!Number.isFinite(scheduledMillis) || scheduledMillis > claimTime) {
          return { type: "skipped" };
        }
        if (claimTime - scheduledMillis > 24 * 60 * 60 * 1000) {
          const errorMessage = "Missed schedule (server was offline)";
          transaction.update(candidate.ref, {
            status: "failed",
            errorMessage,
            lastError: errorMessage,
            completedAt: timestamp,
            updatedAt: timestamp,
            nextAttemptAt: null,
            leaseOwner: null,
            leaseExpiresAt: null,
          });
          return { type: "missed", errorMessage };
        }
        if (data.targetType === "topic" && data.groupId) {
          const siblings = await transaction.get(collection.where("groupId", "==", data.groupId));
          if (siblings.docs.some(doc => doc.id !== candidate.id && doc.data().targetTopic === data.targetTopic)) {
            const errorMessage = "Multiple copies target the same topic. Review the campaign group.";
            transaction.update(candidate.ref, { status: "failed", errorMessage, lastError: errorMessage,
              updatedAt: timestamp, completedAt: timestamp, nextAttemptAt: null });
            return { type: "missed", errorMessage };
          }
        }
        const lease = createLeaseFields(claimTime, owner, crypto.randomUUID());
        transaction.update(candidate.ref, {
          status: "sending",
          attemptCount: FieldValue.increment(1),
          processingStartedAt: timestamp,
          ...lease,
          updatedAt: timestamp,
        });
        return { type: "claimed", data: { ...data, ...lease } };
      }

      // A stale query snapshot must not override a renewed or replaced claim.
      if (data.leaseOwner !== candidate.data.leaseOwner ||
          data.dispatchAttemptId !== candidate.data.dispatchAttemptId ||
          data.leaseExpiresAt?.toMillis?.() > claimTime) return { type: "skipped" };
      const updatedMillis = data.updatedAt?.toMillis?.() ??
        new Date(data.updatedAt || data.processingStartedAt || 0).getTime();
      if (
        data.status === "sending" &&
        Number.isFinite(updatedMillis) &&
        claimTime - updatedMillis >= LEASE_DURATION_MS
      ) {
        const errorMessage = "No receipt after 5 minutes. Check FCM before resending.";
        transaction.update(candidate.ref, {
          status: "unconfirmed",
          errorMessage,
          lastError: errorMessage,
          completedAt: timestamp,
          updatedAt: timestamp,
          nextAttemptAt: null,
          leaseOwner: null,
          leaseExpiresAt: null,
        });
        return { type: "stuck", errorMessage };
      }
      return { type: "skipped" };
    }),
    send: (candidate, data) => (dependencies.deliverCampaign || deliverCampaign)(
      candidate.id,
      data,
    ),
    onError: async (candidate, error, phase) => {
      // Never overwrite a concurrent claim, edit or cancellation.
      if (phase === "claim") return;
      const errorMessage = String(error.message || "Campaign send failed").slice(0, 500);
      await persistLeaseFailure(
        db,
        candidate.ref,
        { expectedStatus: "sending", leaseOwner: owner },
        {
          status: error.code === "RECEIPT_UNCONFIRMED" ? "unconfirmed" : "failed",
          errorMessage, lastError: errorMessage, completedAt: Timestamp.now(),
          updatedAt: Timestamp.now(), nextAttemptAt: null, leaseOwner: null, leaseExpiresAt: null,
        },
      );
    },
  });
  return { ...result, ids: selectedCandidates.map((candidate) => candidate.id) };
}

async function runDueNotifications(limit, dependencies) {
  const db = dependencies.db || getFirestore();
  const now = Timestamp.now();
  const collection = db.collection(NOTIFICATION_COLLECTION);
  let scheduled;
  let expiredProcessing;
  try {
    [scheduled, expiredProcessing] = await Promise.all([
      dueDocuments(collection, "Scheduled", "nextAttemptAt", now, limit),
      dueDocuments(collection, "Processing", "leaseExpiresAt", now, limit),
    ]);
  } catch (error) {
    const indexLink = String(error.message || "").match(/https:\/\/console\.firebase\.google\.com\/\S+/)?.[0];
    console.error(
      "[PushNotifications] Firestore due-query failed.",
      error.message,
      indexLink ? `Create the required index: ${indexLink}` : "",
    );
    throw error;
  }
  const candidates = new Map();
  for (const doc of [...scheduled.docs, ...expiredProcessing.docs]) candidates.set(doc.id, doc.ref);

  let unconfirmed = 0;
  let processed = 0;
  let sent = 0;
  let retryScheduled = 0;
  let failed = 0;
  const owner = crypto.randomUUID();
  for (const [notificationId, ref] of [...candidates.entries()].slice(0, limit)) {
    let claimedData;
    try {
      claimedData = await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists) return null;
        const data = snapshot.data();
        const currentTime = Timestamp.now();
        const scheduledDue =
          data.status === "Scheduled" &&
          data.nextAttemptAt &&
          data.nextAttemptAt.toMillis() <= currentTime.toMillis();
        const processingExpired =
          data.status === "Processing" &&
          data.leaseExpiresAt &&
          data.leaseExpiresAt.toMillis() <= currentTime.toMillis();
        if (!scheduledDue && !processingExpired) return null;
        if (needsProductionSendConfirmation(data)) return null;
        // A crashed legacy worker may already have submitted part of a batch.
        if (processingExpired) {
          transaction.update(ref, {
            status: "unconfirmed", lastError: "Dispatch lease expired. Check FCM before resending.",
            leaseOwner: null, leaseExpiresAt: null, updatedAt: FieldValue.serverTimestamp(),
          });
          return { unconfirmed: true };
        }

        const attempts = Number(data.attemptCount) || 0;
        if (attempts >= MAX_SCHEDULE_ATTEMPTS) {
          transaction.update(ref, {
            status: "Failed",
            lastError: "Scheduled notification exceeded its retry limit.",
            completedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
            leaseOwner: null,
            leaseExpiresAt: null,
          });
          return { exhausted: true };
        }

        const lease = createLeaseFields(Date.now(), owner);
        transaction.update(ref, {
          status: "Processing",
          attemptCount: FieldValue.increment(1),
          processingStartedAt: FieldValue.serverTimestamp(),
          ...lease,
          updatedAt: FieldValue.serverTimestamp(),
        });
        return { ...data, attemptCount: attempts + 1, ...lease };
      });
    } catch (error) {
      console.error("[PushNotifications] Could not claim scheduled notification:", error.message);
      continue;
    }

    if (!claimedData) continue;
    if (claimedData.unconfirmed) { unconfirmed += 1; continue; }
    if (claimedData.exhausted) {
      failed += 1;
      continue;
    }

    try {
      const delivery = claimedData.campaignType === "console"
        ? await (dependencies.deliverCampaign || deliverCampaign)(notificationId, claimedData)
        : await (dependencies.deliverNotification || deliverNotification)(notificationId, claimedData, dependencies);
      processed += 1;
      if (delivery.status === "sent" || delivery.status === "Sent") sent += 1;
      else if (delivery.status === "unconfirmed") unconfirmed += 1;
      else failed += 1;
    } catch (error) {
      if (claimedData.campaignType === "console" || error.code !== "TOKEN_LOOKUP_FAILED") {
        unconfirmed += 1;
        await persistLeaseFailure(
          db,
          ref,
          { expectedStatus: "Processing", leaseOwner: owner },
          {
            status: "unconfirmed", lastError: "Missing receipt. Review batch results before resending.",
            nextAttemptAt: null, leaseOwner: null, leaseExpiresAt: null, updatedAt: FieldValue.serverTimestamp(),
          },
        );
        continue;
      }
      const attempts = Number(claimedData.attemptCount) || 1;
      const terminal = attempts >= MAX_SCHEDULE_ATTEMPTS;
      const retryMinutes = Math.min(60, 2 ** attempts);
      await persistLeaseFailure(
        db,
        ref,
        { expectedStatus: "Processing", leaseOwner: owner },
        {
          status: terminal ? "Failed" : "Scheduled",
          nextAttemptAt: terminal
            ? null
            : Timestamp.fromMillis(Date.now() + retryMinutes * 60 * 1000),
          lastError: String(error.message || "Notification sending failed").slice(0, 500),
          completedAt: terminal ? FieldValue.serverTimestamp() : null,
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: FieldValue.serverTimestamp(),
        },
      );
      if (terminal) failed += 1;
      else retryScheduled += 1;
      console.error(`[PushNotifications] Scheduled send attempt ${attempts} failed:`, error.message);
    }
  }
  return {
    found: candidates.size,
    processed,
    unconfirmed,
    sent,
    retryScheduled,
    failed,
    ids: [...candidates.keys()],
    errors: [],
  };
}

async function runLocalNotificationScheduler() {
  requireLocalSchedulerEnabled();
  return dispatchDueNotifications();
}

async function dispatchDueNotifications(dependencies = {}) {
  const results = await Promise.allSettled([
    processDueCampaigns(50, dependencies),
    runDueNotifications(50, dependencies),
  ]);
  const [campaignRun, notificationRun] = results;
  const campaigns = campaignRun.status === "fulfilled"
    ? campaignRun.value
    : { found: 0, sent: 0, failed: 0, ids: [], errors: [] };
  const notifications = notificationRun.status === "fulfilled"
    ? notificationRun.value
    : { found: 0, processed: 0, sent: 0, failed: 0, ids: [], errors: [] };
  const errors = results.flatMap((result) =>
    result.status === "rejected"
      ? [String(result.reason?.message || result.reason || "Scheduler query failed")]
      : (result.value.errors || []).map((error) => error.errorMessage || String(error)),
  );
  return {
    found: campaigns.found + notifications.found,
    queryFailed: results.some((result) => result.status === "rejected"),
    sent: campaigns.sent + notifications.sent,
    unconfirmed: (campaigns.unconfirmed || 0) + (notifications.unconfirmed || 0),
    failed: campaigns.failed + notifications.failed,
    ids: [...(campaigns.ids || []), ...(notifications.ids || [])],
    errors,
    campaigns,
    notifications,
  };
}

function createNotificationApi(app, { schedulerDependencies, mobileDependencies = {} } = {}) {
  const adminOnly = authenticateAdmin;
  const mobileOnly = (req, res, next) => authenticateMobileUser(req, res, next, mobileDependencies.auth);

  app.post("/api/campaigns/run-scheduler", adminOnly, async (_req, res) => {
    if (
      process.env.NODE_ENV === "production" ||
      isProductionFirebaseProject()
    ) {
      return res.status(404).json({
        found: 0,
        sent: 0,
        failed: 0,
        errors: ["The manual scheduler endpoint is available only in development."],
      });
    }

    try {
      const result = await runLocalNotificationScheduler();
      return res.json({
        found: result.found,
        sent: result.sent,
        failed: result.failed,
        errors: result.errors,
      });
    } catch (error) {
      console.error("[CampaignScheduler] Manual run failed:", error.message);
      return res.status(500).json({
        found: 0,
        sent: 0,
        failed: 0,
        errors: [String(error.message || "Scheduler run failed")],
      });
    }
  });

  app.get("/api/campaigns", adminOnly, async (req, res) => {
    try {
      const requestedPage = Number.parseInt(String(req.query.page || "1"), 10);
      const requestedPageSize = Number.parseInt(String(req.query.pageSize || "25"), 10);
      const page = Number.isFinite(requestedPage) ? Math.max(1, requestedPage) : 1;
      const pageSize = Number.isFinite(requestedPageSize)
        ? Math.min(Math.max(requestedPageSize, 1), 100)
        : 25;
      const requestedStatus = typeof req.query.status === "string" ? req.query.status : "All";
      const validCampaignStatuses = new Set([
        "All", "Draft", "Scheduled", "Sending", "Completed", "Failed", "Cancelled", "Unconfirmed",
      ]);
      if (!validCampaignStatuses.has(requestedStatus)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_STATUS",
          error: "Unknown campaign status.",
        });
      }

      const from = req.query.from ? new Date(String(req.query.from)) : null;
      const to = req.query.to ? new Date(String(req.query.to)) : null;
      if (to && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to))) {
        to.setUTCHours(23, 59, 59, 999);
      }
      if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) {
        return res.status(400).json({
          success: false,
          code: "INVALID_DATE_RANGE",
          error: "Campaign date filters must be valid dates.",
        });
      }

      const search = typeof req.query.search === "string"
        ? req.query.search.trim().toLowerCase()
        : "";
      const target = typeof req.query.target === "string"
        ? req.query.target.trim().toLowerCase()
        : "";
      const sortAscending = String(req.query.sort || "updatedAt:desc")
        .toLowerCase()
        .endsWith(":asc");

      const snapshot = await getFirestore()
        .collection(NOTIFICATION_COLLECTION)
        .get();
      const campaigns = snapshot.docs
        .map((doc) => serializeCampaign(doc.id, doc.data()))
        .filter((campaign) => {
          if (
            requestedStatus !== "All" &&
            campaignStatusLabel(campaign.status) !== requestedStatus
          ) return false;
          if (target === "segment" && campaign.targetType !== "segment") return false;
          if (target === "topic" && campaign.targetType !== "topic") return false;
          if (
            target &&
            target !== "segment" &&
            target !== "topic" &&
            target !== campaign.targetTopic?.toLowerCase()
          ) return false;
          const contents = `${campaign.title} ${campaign.message} ${campaign.notificationName || ""}`
            .toLowerCase();
          if (search && !contents.includes(search)) return false;
          const campaignDate = Date.parse(
            campaign.scheduledAt || campaign.sentAt || campaign.updatedAt || campaign.createdAt || "",
          );
          if (from && (!Number.isFinite(campaignDate) || campaignDate < from.getTime())) return false;
          if (to && (!Number.isFinite(campaignDate) || campaignDate > to.getTime())) return false;
          return true;
        })
        .sort((left, right) => {
          const leftUpdated = Date.parse(left.updatedAt || left.createdAt || "") || 0;
          const rightUpdated = Date.parse(right.updatedAt || right.createdAt || "") || 0;
          return sortAscending ? leftUpdated - rightUpdated : rightUpdated - leftUpdated;
        });
      const total = campaigns.length;
      const start = (page - 1) * pageSize;
      return res.json({
        success: true,
        campaigns: campaigns.slice(start, start + pageSize),
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      });
    } catch (error) {
      console.error("[Campaigns] List failed:", error.message);
      return res.status(500).json({
        success: false,
        code: "CAMPAIGNS_LIST_FAILED",
        error: "Could not load campaigns.",
      });
    }
  });

  app.get("/api/campaigns/reports", adminOnly, async (_req, res) => {
    try {
      const db = getFirestore();
      const [snapshot, devices, profiles] = await Promise.all([
        db.collection(NOTIFICATION_COLLECTION).get(),
        db.collection(TOKEN_COLLECTION).where("active", "==", true)
          .select("active", "userId", "role", "preferredLanguage", "fcmToken").get(),
        db.collection("users").count().get(),
      ]);
      const campaigns = snapshot.docs.map((doc) => serializeCampaign(doc.id, doc.data()));
      const report = campaigns.reduce((totals, campaign) => {
        const status = campaignStatusLabel(campaign.status);
        totals.total += 1;
        totals[status.toLowerCase()] = (totals[status.toLowerCase()] || 0) + 1;
        if (campaign.fcmMessageId && status === "Completed") totals.acceptedTopics += 1;
        totals.sendsCount += Number(campaign.sendsCount) || 0;
        totals.failureCount += Number(campaign.failureCount) || 0;
        return totals;
      }, {
        total: 0,
        draft: 0,
        scheduled: 0,
        sending: 0,
        completed: 0,
        acceptedTopics: 0,
        unconfirmed: 0,
        failed: 0,
        cancelled: 0,
        sendsCount: 0,
        registrations: { ...await reportRegistrationStats(db, devices.docs), totalProfiles: profiles.data().count },
        estimatedAudience: null,
        failureCount: 0,
      });
      return res.json({ success: true, report });
    } catch (error) {
      console.error("[Campaigns] Report failed:", error.message);
      return res.status(500).json({
        success: false,
        code: "CAMPAIGNS_REPORT_FAILED",
        error: "Could not load campaign reports.",
      });
    }
  });

  app.get("/api/campaigns/:id", adminOnly, async (req, res) => {
    try {
      const db = getFirestore();
      const ref = db.collection(NOTIFICATION_COLLECTION).doc(req.params.id);
      const [snapshot, results] = await Promise.all([
        ref.get(),
        ref.collection(DELIVERY_RESULTS_COLLECTION).orderBy("createdAt", "asc").get(),
      ]);
      if (!snapshot.exists) {
        return res.status(404).json({
          success: false,
          code: "NOT_FOUND",
          error: "Campaign was not found.",
        });
      }
      const data = snapshot.data();
      const groupSnapshot = data.campaignType === "console" && data.groupId
        ? await db.collection(NOTIFICATION_COLLECTION)
          .where("groupId", "==", data.groupId)
          .get()
        : null;
      return res.json({
        success: true,
        campaign: serializeCampaign(snapshot.id, snapshot.data()),
        groupCampaigns: groupSnapshot
          ? groupSnapshot.docs.map((doc) => serializeCampaign(doc.id, doc.data()))
          : [serializeCampaign(snapshot.id, data)],
        deliveryResults: results.docs.map((doc) => ({
          id: doc.id,
          ...doc.data(),
          createdAt: asIso(doc.data().createdAt),
        })),
      });
    } catch (error) {
      console.error("[Campaigns] Detail failed:", error.message);
      return res.status(500).json({
        success: false,
        code: "CAMPAIGN_DETAIL_FAILED",
        error: "Could not load campaign details.",
      });
    }
  });

  app.post("/api/campaigns", adminOnly, async (req, res) => {
    try {
      const result = await createCampaigns(req.body, req.notificationAdmin);
      return res.status(req.body?.groupId ? 200 : 201).json({ success: true, ...result });
    } catch (error) {
      console.error("[Campaigns] Save failed:", error.message);
      return res.status(error.status || 500).json({
        success: false,
        code: error.code || "CAMPAIGN_CREATE_FAILED",
        error: error.message || "Could not create or publish the campaign.",
        ...(error.field ? { field: error.field } : {}),
      });
    }
  });

  app.post("/api/campaigns/test", adminOnly, async (req, res) => {
    try {
      const result = await sendTestCampaign(req.body);
      return res.json({ success: result.failureCount === 0, ...result });
    } catch (error) {
      console.error("[Campaigns] Test send failed:", error.message);
      return res.status(error.status || 500).json({
        success: false,
        code: error.code || "CAMPAIGN_TEST_FAILED",
        error: error.status ? error.message : "Could not send the test message.",
      });
    }
  });

  app.post("/api/campaigns/:id/duplicate", adminOnly, async (req, res) => {
    try {
      const campaign = await duplicateCampaign(req.params.id, req.notificationAdmin);
      return res.status(201).json({ success: true, campaign });
    } catch (error) {
      console.error("[Campaigns] Duplicate failed:", error.message);
      return res.status(error.status || 500).json({
        success: false,
        code: error.code || "CAMPAIGN_DUPLICATE_FAILED",
        error: error.status ? error.message : "Could not duplicate the campaign.",
      });
    }
  });

  app.post("/api/campaigns/:id/send", adminOnly, async (req, res) => {
    try {
      const campaign = await duplicateCampaign(
        req.params.id,
        req.notificationAdmin,
        true,
        req.body?.confirmedProductionSend === true,
        getFirestore(),
        { requestId: req.body?.requestId },
      );
      return res.json({ success: true, campaign });
    } catch (error) {
      console.error("[Campaigns] Send-again failed:", error.message);
      return res.status(error.status || 500).json({
        success: false,
        code: error.code || "CAMPAIGN_SEND_FAILED",
        error: error.status ? error.message : "Could not send the campaign again.",
      });
    }
  });

  app.post("/api/campaigns/:id/cancel", adminOnly, async (req, res) => {
    try {
      const campaign = await cancelCampaign(req.params.id);
      return res.json({ success: true, campaign });
    } catch (error) {
      console.error("[Campaigns] Cancel failed:", error.message);
      return res.status(error.status || 500).json({
        success: false,
        code: error.code || "CAMPAIGN_CANCEL_FAILED",
        error: error.status ? error.message : "Could not cancel the campaign.",
      });
    }
  });

  app.delete("/api/campaigns/:id", adminOnly, async (req, res) => {
    try {
      await deleteCampaign(req.params.id);
      return res.json({ success: true, deleted: true });
    } catch (error) {
      console.error("[Campaigns] Delete failed:", error.message);
      return res.status(error.status || 500).json({
        success: false,
        code: error.code || "CAMPAIGN_DELETE_FAILED",
        error: error.status ? error.message : "Could not delete the campaign.",
      });
    }
  });

  app.post("/api/admin/push-notifications/translate", adminOnly, async (req, res) => {
    try {
      const title = normalizeText(req.body?.title, "Title", MAX_TITLE_LENGTH);
      const message = normalizeText(req.body?.message, "Message", MAX_MESSAGE_LENGTH);
      const [tamil, hindi] = await Promise.all([
        translateText(title, message, "ta"),
        translateText(title, message, "hi"),
      ]);
      return res.json({
        success: true,
        translations: {
          en: { title, message },
          ta: tamil,
          hi: hindi,
        },
      });
    } catch (error) {
      return res.status(error.status || 502).json({
        success: false,
        code: error.code || "TRANSLATION_FAILED",
        error: error.message || "Could not translate notification.",
      });
    }
  });

  app.post("/api/admin/push-notifications/images", adminOnly, async (req, res) => {
    try {
      const imageUrl = await uploadNotificationImage(req.body);
      return res.status(201).json({ success: true, imageUrl });
    } catch (error) {
      console.error("[PushNotifications] Image upload failed:", error.message);
      return res.status(error.status || 500).json({
        success: false,
        code: error.code || "IMAGE_UPLOAD_FAILED",
        error: error.status ? error.message : "Could not upload the notification image.",
      });
    }
  });

  app.post("/api/admin/push-notifications", adminOnly, async (req, res) => {
    try {
      const notification = await createNotification(
        req.body,
        req.notificationAdmin,
        schedulerDependencies?.db || getFirestore(),
      );
      return res.status(201).json({ success: true, notification });
    } catch (error) {
      return res.status(error.status || 500).json({
        success: false,
        code: error.code || "CREATE_FAILED",
        error: error.status ? error.message : "Could not create the notification.",
      });
    }
  });

  app.get("/api/admin/push-notifications", adminOnly, async (req, res) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : "";
      if (status && status !== "All" && !VALID_STATUSES.has(status)) {
        return res.status(400).json({ success: false, code: "INVALID_STATUS", error: "Unknown notification status." });
      }
      const requestedLimit = Number.parseInt(String(req.query.limit || "100"), 10);
      const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 200) : 100;
      let query = getFirestore().collection(NOTIFICATION_COLLECTION);
      if (status && status !== "All") query = query.where("status", "==", status);
      const snapshot = await query.orderBy("createdAt", "desc").limit(limit).get();
      const notifications = snapshot.docs.map((doc) =>
        serializeNotification(doc.id, doc.data()),
      );
      return res.json({ success: true, notifications });
    } catch (error) {
      console.error("[PushNotifications] History read failed:", error.message);
      return res.status(500).json({ success: false, code: "HISTORY_FAILED", error: "Could not load notification history." });
    }
  });

  app.get("/api/admin/notifications", adminOnly, async (_req, res) => {
    try {
      const snapshot = await getFirestore().collection("notifications").get();
      const notifications = snapshot.docs
        .map((doc) => serializeAdminSystemNotification(doc.id, doc.data()))
        .sort(
          (left, right) =>
            Date.parse(right.createdAt || "") - Date.parse(left.createdAt || ""),
        );
      return res.json({ success: true, notifications });
    } catch (error) {
      console.error("[AdminNotifications] History read failed:", error.message);
      return res.status(500).json({
        success: false,
        code: "ADMIN_NOTIFICATION_HISTORY_FAILED",
        error: "Could not load platform notifications.",
      });
    }
  });

  app.get("/api/admin/push-notifications/:id", adminOnly, async (req, res) => {
    try {
      const ref = getFirestore().collection(NOTIFICATION_COLLECTION).doc(req.params.id);
      const [snapshot, results] = await Promise.all([
        ref.get(),
        ref.collection(DELIVERY_RESULTS_COLLECTION).orderBy("createdAt", "asc").get(),
      ]);
      if (!snapshot.exists) {
        return res.status(404).json({ success: false, code: "NOT_FOUND", error: "Notification was not found." });
      }
      return res.json({
        success: true,
        notification: serializeNotification(snapshot.id, snapshot.data()),
        deliveryResults: results.docs.map((doc) => ({ id: doc.id, ...doc.data(), createdAt: asIso(doc.data().createdAt) })),
      });
    } catch (error) {
      console.error("[PushNotifications] Detail read failed:", error.message);
      return res.status(500).json({ success: false, code: "DETAIL_FAILED", error: "Could not load notification details." });
    }
  });

  app.post("/api/admin/push-notifications/:id/send", adminOnly, async (req, res) => {
    const db = schedulerDependencies?.db || getFirestore();
    try {
      const data = await beginImmediateSend(
        req.params.id,
        req.body?.confirmedProductionSend === true,
        db,
      );
      try {
        const result = await (schedulerDependencies?.deliverNotification || deliverNotification)(
          req.params.id,
          data,
          schedulerDependencies,
        );
        return res.json({ success: true, notificationId: req.params.id, ...result });
      } catch (error) {
        await persistLeaseFailure(
          db,
          db.collection(NOTIFICATION_COLLECTION).doc(req.params.id),
          { expectedStatus: "Processing", leaseOwner: data.leaseOwner },
          {
            status: error.code === "TOKEN_LOOKUP_FAILED" ? "Failed" : "unconfirmed",
            lastError: error.code === "TOKEN_LOOKUP_FAILED" ? error.message : "FCM acceptance unknown. Check batch results.",
            completedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
            leaseOwner: null,
            leaseExpiresAt: null,
          },
        );
        throw error;
      }
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ success: false, code: error.code, error: error.message });
      }
      console.error("[PushNotifications] Immediate send failed:", error.message);
      return res.status(500).json({ success: false, code: "SEND_FAILED", error: "Could not send the notification." });
    }
  });

  app.post("/api/admin/push-notifications/:id/cancel", adminOnly, async (req, res) => {
    try {
      const ref = getFirestore().collection(NOTIFICATION_COLLECTION).doc(req.params.id);
      const notification = await getFirestore().runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists) throw requestError(404, "NOT_FOUND", "Notification was not found.");
        const data = snapshot.data();
        if (data.status !== "Scheduled") {
          throw requestError(409, "INVALID_STATUS", "Only pending scheduled notifications can be cancelled.");
        }
        transaction.update(ref, {
          status: "Cancelled",
          cancelledAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
          nextAttemptAt: null,
        });
        return data;
      });
      return res.json({
        success: true,
        notification: serializeNotification(req.params.id, {
          ...notification,
          status: "Cancelled",
          cancelledAt: new Date(),
        }),
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ success: false, code: error.code, error: error.message });
      }
      console.error("[PushNotifications] Cancellation failed:", error.message);
      return res.status(500).json({ success: false, code: "CANCEL_FAILED", error: "Could not cancel the scheduled notification." });
    }
  });

  async function reconcileDevices(db, refs, registering) {
    if (!refs.length) return;
    const results = await syncTopics({
      db, messaging: mobileDependencies.messaging || getMessaging(),
      wait: mobileDependencies.wait, entries: refs.map(ref => ({ ref })),
    });
    if (registering && results[0] === "invalid") {
      throw requestError(410, "DEVICE_TOKEN_EXPIRED", "Refresh this device token.");
    }
    if (results.some(result => !["success", "synced", "invalid"].includes(result))) {
      throw requestError(503, "TOPIC_SYNC_PENDING", "Retry device synchronization.");
    }
  }

  app.post("/api/mobile/notification-tokens/register", mobileOnly, async (req, res) => {
    try {
      const uid = req.mobileUser.uid;
      const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
      const role = typeof req.body?.role === "string" ? req.body.role.trim().toLowerCase() : "";
      const requested = req.body?.preferredLanguage;
      const language = requested == null || requested === "und" ? "und" : deviceLanguage(requested);
      const previousToken = typeof req.body?.previousToken === "string"
        ? req.body.previousToken.trim()
        : "";

      if (!validDeviceToken(token)) {
        throw requestError(400, "INVALID_TOKEN", "The FCM registration token is invalid.");
      }
      if (!SUPPORTED_ROLES.has(role)) {
        throw requestError(400, "INVALID_ROLE", "The active app role is invalid.");
      }
      if (req.body?.previousToken != null && !validDeviceToken(previousToken)) {
        throw requestError(400, "INVALID_TOKEN", "Invalid previous FCM token.");
      }
      if (!language) {
        throw requestError(400, "INVALID_LANGUAGE", "The preferred application language is invalid.");
      }

      const db = mobileDependencies.db || getFirestore();
      const userRef = db.collection("users").doc(uid);
      const tokenRef = db.collection(TOKEN_COLLECTION).doc(hashToken(token));
      const previousRef = previousToken && previousToken !== token
        ? db.collection(TOKEN_COLLECTION).doc(hashToken(previousToken)) : null;
      const refs = await db.runTransaction(async (transaction) => {
        const [currentSnapshot, previousSnapshot, profile, roleSnapshot] = await Promise.all([
          transaction.get(tokenRef),
          previousRef ? transaction.get(previousRef) : null,
          transaction.get(userRef),
          transaction.get(userRef.collection("roles").doc(role)),
        ]);
        if (!roleSnapshot.exists) {
          throw requestError(403, "ROLE_NOT_AUTHORIZED", "This user profile does not have the selected role.");
        }
        const trusted = deviceLanguage(profile.data()?.language);
        if (trusted && language !== "und" && trusted !== language) {
          throw requestError(409, "LANGUAGE_MISMATCH", "Refresh the preferred language and retry.");
        }
        if (
          currentSnapshot.exists &&
          currentSnapshot.data().userId !== uid &&
          currentSnapshot.data().active === true
        ) {
          throw requestError(409, "TOKEN_ALREADY_REGISTERED", "This device token is registered to another account. Sign out from that account first.");
        }
        const devices = [tokenRef];
        if (
          previousSnapshot?.exists &&
          previousSnapshot.data().userId === uid
        ) {
          const previous = previousSnapshot.data();
          if (previous.active || previous.topicSync?.pending) devices.push(previousRef);
          if (previous.active) transaction.update(previousRef, {
            active: false,
            topicSync: pendingTopics(previous),
            invalidatedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
        const current = currentSnapshot.data() || {};
        const preferredLanguage = trusted || language;
        const unchanged = current.active && current.preferredLanguage === preferredLanguage;
        transaction.set(tokenRef, {
          ...current,
          fcmToken: token,
          userId: uid,
          role,
          preferredLanguage,
          topicSync: unchanged && current.topicSync ? current.topicSync : pendingTopics(current),
          active: true,
          createdAt: currentSnapshot.exists
            ? currentSnapshot.data().createdAt || FieldValue.serverTimestamp()
            : FieldValue.serverTimestamp(),
          lastSeenAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
          invalidatedAt: null,
        });
        return devices;
      });
      await reconcileDevices(db, refs, true);
      return res.json({ success: true, registered: true });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ success: false, code: error.code, error: error.message });
      }
      console.error("[PushNotifications] Token registration failed:", error.code || "UNKNOWN");
      return res.status(500).json({ success: false, code: "TOKEN_REGISTER_FAILED", error: "Could not register this device for notifications." });
    }
  });

  app.post("/api/mobile/notification-tokens/unregister", mobileOnly, async (req, res) => {
    try {
      const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
      if (!validDeviceToken(token)) {
        throw requestError(400, "INVALID_TOKEN", "The FCM registration token is invalid.");
      }
      const db = mobileDependencies.db || getFirestore();
      const ref = db.collection(TOKEN_COLLECTION).doc(hashToken(token));
      const cleanup = await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists) return;
        if (snapshot.data().userId !== req.mobileUser.uid) {
          throw requestError(403, "TOKEN_OWNER_MISMATCH", "This device token does not belong to the authenticated user.");
        }
        if (!snapshot.data().active && snapshot.data().topicSync) return snapshot.data().topicSync.pending;
        transaction.update(ref, {
          active: false,
          topicSync: pendingTopics(snapshot.data()),
          invalidatedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return true;
      });
      if (cleanup) await reconcileDevices(db, [ref], false);
      return res.json({ success: true, unregistered: true });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ success: false, code: error.code, error: error.message });
      }
      console.error("[PushNotifications] Token unregistration failed:", error.code || "UNKNOWN");
      return res.status(500).json({ success: false, code: "TOKEN_UNREGISTER_FAILED", error: "Could not unregister this device." });
    }
  });

  function authenticateScheduler(req, res) {
    const expected = process.env.NOTIFICATION_SCHEDULER_SECRET || "";
    const supplied = parseBearerToken(req);
    if (!expected.trim()) {
      return res.status(503).json({ success: false, code: "SCHEDULER_NOT_CONFIGURED", error: "The notification scheduler is not configured." });
    }
    const expectedBuffer = Buffer.from(expected);
    const suppliedBuffer = Buffer.from(supplied);
    if (
      expectedBuffer.length !== suppliedBuffer.length ||
      !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
    ) {
      return res.status(401).json({ success: false, code: "SCHEDULER_AUTH_FAILED", error: "The scheduler request is not authorized." });
    }
    return true;
  }

  // Dedicated read-only probe. Do not use dispatchDueNotifications here.
  app.post("/api/internal/push-notifications/scheduler-check", async (req, res) => {
    const auth = authenticateScheduler(req, res);
    if (auth !== true) return auth;
    try {
      const projectId = schedulerDependencies?.projectId ?? getApp().options.projectId;
      const db = schedulerDependencies?.db || getFirestore();
      await db.collection(NOTIFICATION_COLLECTION).where("status", "==", "scheduled")
        .limit(1).get();
      const production = isProductionFirebaseProject();
      return res.status(200).json({
        success: true, protocol: 1, projectId,
        embeddedDisabled: !shouldStartCampaignScheduler(production),
        externalEnabled: allowsExternalDispatch(production),
      });
    } catch {
      return res.status(503).json({ success: false, code: "SCHEDULER_CHECK_FAILED" });
    }
  });

  app.post("/api/internal/push-notifications/run-due", async (req, res) => {
    if (!allowsExternalDispatch(isProductionFirebaseProject())) {
      return res.status(503).json({ success: false, code: "SCHEDULER_DISABLED", error: "Production dispatch disabled." });
    }
    const auth = authenticateScheduler(req, res);
    if (auth !== true) return auth;
    try {
      const result = await dispatchDueNotifications(schedulerDependencies);
      return res.status(result.queryFailed ? 503 : 200).json({
        success: !result.queryFailed,
        ...result,
      });
    } catch (error) {
      console.error("[PushNotifications] Scheduled dispatch failed:", error.message);
      return res.status(500).json({ success: false, code: "SCHEDULER_RUN_FAILED", error: "Could not process scheduled notifications." });
    }
  });
}

module.exports = {
  createNotificationApi,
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
  normalizeTopic,
  normalizeCampaignLanguage,
  resolveCampaignTopic,
  normalizeCampaignData,
  normalizeCampaignImageUrl,
  isPublicIpAddress,
  downloadCampaignImage,
  isFirebaseStorageDownloadUrl,
  campaignStatusLabel,
  normalizeCampaignInput,
  createCampaignFcmMessage,
  deliverCampaign,
  isProductionFirebaseProject,
  serializeCampaign,
  needsProductionSendConfirmation,
  isLocalDevBypassRequest,
  createCampaigns,
  createNotification,
  beginImmediateSend,
  deliverNotification,
  duplicateCampaign,
  deleteCampaign,
  cancelCampaign,
  runDueCampaigns,
  runLocalNotificationScheduler,
};
