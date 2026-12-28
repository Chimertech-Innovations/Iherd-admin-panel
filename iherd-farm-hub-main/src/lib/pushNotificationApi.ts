import { auth } from "@/lib/firebase";
import { supabase } from "@/lib/supabase";
import { getApiBaseUrlSync } from "@/lib/apiClient";

export type NotificationRole = "farmer" | "veterinarian" | "seller";
export type NotificationLanguage = "en" | "ta" | "hi";
export type NotificationStatus =
  | "Draft"
  | "Scheduled"
  | "Processing"
  | "Sent"
  | "Partially Failed"
  | "Failed"
  | "Cancelled"
  | "unconfirmed";

export interface NotificationTranslation {
  title: string;
  message: string;
}

export interface PushNotificationRecord {
  id: string;
  notificationId: string;
  title: string;
  message: string;
  audience: { all: boolean; roles: NotificationRole[] };
  translations: Partial<Record<NotificationLanguage, NotificationTranslation>>;
  imageUrl?: string | null;
  deliveryType: "immediate" | "scheduled";
  status: NotificationStatus;
  createdBy: { uid: string; email: string };
  createdAt: string | null;
  scheduledAt?: string | null;
  scheduledLocal?: string | null;
  timeZone?: string | null;
  sentAt?: string | null;
  completedAt?: string | null;
  targetCount?: number;
  acceptedCount?: number;
  failedCount?: number;
  lastError?: string | null;
  result?: {
    targetCount: number;
    acceptedCount: number;
    failedCount: number;
    errorCodes?: Record<string, number>;
    deliveryBatches?: Array<{
      role: string;
      language: string;
      targetCount: number;
      acceptedCount: number;
      failedCount: number;
      errorCodes: Record<string, number>;
      invalidatedTokenCount: number;
    }>;
    acceptedMeansFcmAcceptedNotDeviceDelivery?: boolean;
  };
}

export interface NotificationDeliveryResult {
  id: string;
  role: string;
  language: string;
  targetCount: number;
  acceptedCount: number;
  failedCount: number;
  errorCodes: Record<string, number>;
  invalidatedTokenCount: number;
  createdAt: string | null;
}

export interface PushNotificationDetails {
  notification: PushNotificationRecord;
  deliveryResults: NotificationDeliveryResult[];
}

export interface CreatePushNotificationInput {
  confirmedProductionSend?: boolean;
  title: string;
  message: string;
  audience: { all: boolean; roles: NotificationRole[] };
  translations: Partial<Record<NotificationLanguage, NotificationTranslation>>;
  imageUrl: string | null;
  deliveryType: "immediate" | "scheduled";
  scheduledAt?: string;
  scheduledLocal?: string;
  timeZone?: string;
}

export interface AdminSystemNotification {
  id: string;
  title?: string;
  subject?: string;
  message?: string;
  body?: string;
  sender?: string;
  from?: string;
  status?: string;
  read?: boolean;
  createdAt: string | null;
  timestamp?: string | null;
  datetime?: string | null;
  time?: string | null;
}

export type CampaignLanguage = NotificationLanguage | "id" | "kn" | "pa" | "mr" | "all";
export type CampaignAction = "publish" | "schedule" | "draft";
export type CampaignStatus =
  "Draft" | "Scheduled" | "Sending" | "Unconfirmed" | "Completed" | "Failed" | "Cancelled";

export interface CampaignVariant {
  language: Exclude<CampaignLanguage, "all">;
  title: string;
  message: string;
  imageUrl?: string | null;
}

export interface MessagingCampaign {
  id: string;
  notificationId: string;
  groupId: string;
  campaignType?: "console" | "legacy" | string;
  language: CampaignLanguage;
  title: string;
  message: string;
  notificationName?: string;
  imageUrl?: string | null;
  targetType: "segment" | "topic";
  targetTopic: string;
  status: string;
  deliveryType: "immediate" | "scheduled";
  createdAt: string | null;
  updatedAt: string | null;
  scheduledAt?: string | null;
  scheduledLocal?: string | null;
  timeZone?: string | null;
  sentAt?: string | null;
  completedAt?: string | null;
  analyticsLabel?: string | null;
  copyStatuses?: string[];
  cancelledAt?: string | null;
  sendsCount?: number | null;
  successCount?: number | null;
  failureCount?: number;
  estimatedAudience?: number | null;
  impressionsCount?: number | null;
  fcmMessageId?: string | null;
  rawFcmJson?: Record<string, unknown> | null;
  lastError?: string | null;
  channelId?: string;
  soundEnabled?: boolean;
  customData?: Record<string, string>;
  customDataRows?: Array<{ key: string; value: string }>;
  errorMessage?: string | null;
  confirmedProductionSend?: boolean;
}

export interface CampaignFilters {
  search?: string;
  status?: CampaignStatus | "All";
  target?: string;
  from?: string;
  to?: string;
  sort?: "updatedAt:asc" | "updatedAt:desc";
  page?: number;
  pageSize?: number;
}

export interface CampaignListResult {
  campaigns: MessagingCampaign[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface CampaignDetails {
  campaign: MessagingCampaign;
  groupCampaigns?: MessagingCampaign[];
  deliveryResults: NotificationDeliveryResult[];
}

export interface CreateCampaignInput {
  requestId?: string;
  action: CampaignAction;
  groupId?: string;
  deliveryType?: "immediate" | "scheduled";
  title?: string;
  message?: string;
  imageUrl?: string | null;
  notificationName?: string;
  targetType: "segment" | "topic";
  topic?: string;
  language: CampaignLanguage;
  createLanguageCopies?: boolean;
  variants?: CampaignVariant[];
  scheduledAt?: string;
  scheduledLocal?: string;
  timeZone?: string;
  channelId: string;
  soundEnabled: boolean;
  customData: Array<{ key: string; value: string }>;
  confirmedProductionSend?: boolean;
}

export interface CampaignReport {
  total: number;
  draft: number;
  scheduled: number;
  sending: number;
  completed: number;
  acceptedTopics: number;
  unconfirmed: number;
  failed: number;
  cancelled: number;
  sendsCount: number;
  estimatedAudience: number | null;
  registrations?: {
    active: number;
    registeredAccounts?: number;
    totalProfiles?: number;
    byRole: Record<NotificationRole, number>;
    byLanguage: Record<Exclude<CampaignLanguage, "all"> | "und", number>;
  };
  failureCount: number;
}

export class NotificationAuthNetworkError extends Error {
  constructor() {
    super(
      "Couldn’t reach Firebase to refresh your admin session. Check your connection and retry.",
    );
  }
}

// Share only an in-flight lookup for the same signed-in user. Never cache a token.
const pendingTokens = new WeakMap<NonNullable<typeof auth.currentUser>, Promise<string>>();

async function getAccessToken(): Promise<string | null> {
  if (supabase) {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw new Error(error.message || "Could not read the admin session.");
    if (data.session?.access_token) return data.session.access_token;
  }

  await auth.authStateReady();
  const firebaseUser = auth.currentUser;
  if (!firebaseUser) return null;
  let pending = pendingTokens.get(firebaseUser);
  if (!pending) {
    pending = firebaseUser.getIdToken().finally(() => pendingTokens.delete(firebaseUser));
    pendingTokens.set(firebaseUser, pending);
  }
  try {
    const token = await pending;
    if (auth.currentUser !== firebaseUser) throw new Error("Admin session changed. Please retry.");
    return token;
  } catch (error) {
    if ((error as { code?: string })?.code === "auth/network-request-failed") {
      throw new NotificationAuthNetworkError();
    }
    throw error;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

function canUseLocalDevBypass(baseUrl: string): boolean {
  if (
    !import.meta.env.DEV ||
    import.meta.env.VITE_DEV_BYPASS_AUTH !== "true" ||
    typeof window === "undefined" ||
    !isLoopbackHost(window.location.hostname)
  ) {
    return false;
  }
  try {
    return isLoopbackHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

export async function notificationApiRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const baseUrl = getApiBaseUrlSync().replace(/\/$/, "");
  // Bound polling reads including session lookup and response body consumption.
  // Never time out a publish here: retrying an ambiguous write could send twice.
  if (path.startsWith("/api/campaigns") && (options.method ?? "GET") === "GET") {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        performNotificationRequest<T>(baseUrl, path, {
          ...options,
          signal: options.signal
            ? AbortSignal.any([options.signal, controller.signal])
            : controller.signal,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("Campaign data request timed out. Please retry."));
            controller.abort();
          }, 20000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  return performNotificationRequest<T>(baseUrl, path, options);
}

async function performNotificationRequest<T>(
  baseUrl: string,
  path: string,
  options: RequestInit,
): Promise<T> {
  const token = await getAccessToken();
  const allowLocalBypass = canUseLocalDevBypass(baseUrl);
  if (!token && !allowLocalBypass) {
    throw new Error("Your admin session has expired. Sign in again.");
  }
  const method = options.method || "GET";
  if (import.meta.env.DEV) {
    console.debug("[Notification API] Request", {
      method,
      path,
    });
  }
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  const body = await response.json().catch(() => null);
  if (import.meta.env.DEV) {
    console.debug("[Notification API] Response", {
      method,
      path,
      status: response.status,
    });
  }
  if (!response.ok) {
    const message =
      typeof body?.error === "string"
        ? body.error
        : `Notification API request failed (HTTP ${response.status}).`;
    throw new Error(message);
  }
  return body as T;
}

export async function listPushNotifications(): Promise<PushNotificationRecord[]> {
  const response = await notificationApiRequest<{
    success: boolean;
    notifications: PushNotificationRecord[];
  }>("/api/admin/push-notifications?limit=200");
  return response.notifications;
}

export async function listAdminSystemNotifications(): Promise<AdminSystemNotification[]> {
  const response = await notificationApiRequest<{
    success: boolean;
    notifications: AdminSystemNotification[];
  }>("/api/admin/notifications");
  return response.notifications;
}

export async function getPushNotification(
  notificationId: string,
): Promise<PushNotificationDetails> {
  return notificationApiRequest<PushNotificationDetails>(
    `/api/admin/push-notifications/${encodeURIComponent(notificationId)}`,
  );
}

export async function createPushNotification(
  input: CreatePushNotificationInput,
): Promise<PushNotificationRecord> {
  const response = await notificationApiRequest<{
    success: boolean;
    notification: PushNotificationRecord;
  }>("/api/admin/push-notifications", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return response.notification;
}

export async function sendPushNotification(
  notificationId: string,
  confirmedProductionSend = false,
): Promise<{
  success: boolean;
  status: NotificationStatus;
  targetCount: number;
  acceptedCount: number;
  failedCount: number;
  error?: string;
}> {
  return notificationApiRequest(
    `/api/admin/push-notifications/${encodeURIComponent(notificationId)}/send`,
    { method: "POST", body: JSON.stringify({ confirmedProductionSend }) },
  );
}

export async function schedulePushNotification(
  input: CreatePushNotificationInput,
): Promise<PushNotificationRecord> {
  return createPushNotification({ ...input, deliveryType: "scheduled" });
}

export async function cancelPushNotification(notificationId: string): Promise<void> {
  await notificationApiRequest(
    `/api/admin/push-notifications/${encodeURIComponent(notificationId)}/cancel`,
    { method: "POST", body: JSON.stringify({}) },
  );
}

export async function translatePushNotification(
  title: string,
  message: string,
): Promise<Partial<Record<NotificationLanguage, NotificationTranslation>>> {
  const response = await notificationApiRequest<{
    success: boolean;
    translations: Partial<Record<NotificationLanguage, NotificationTranslation>>;
  }>("/api/admin/push-notifications/translate", {
    method: "POST",
    body: JSON.stringify({ title, message }),
  });
  return response.translations;
}

export async function uploadPushNotificationImage(file: File): Promise<string> {
  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the selected image."));
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      const separator = dataUrl.indexOf(",");
      if (separator < 0) {
        reject(new Error("The selected image could not be encoded."));
        return;
      }
      resolve(dataUrl.slice(separator + 1));
    };
    reader.readAsDataURL(file);
  });

  const response = await notificationApiRequest<{
    success: boolean;
    imageUrl: string;
  }>("/api/admin/push-notifications/images", {
    method: "POST",
    body: JSON.stringify({
      fileName: file.name,
      mimeType: file.type,
      base64,
    }),
  });
  return response.imageUrl;
}

export async function listCampaigns(filters: CampaignFilters): Promise<CampaignListResult> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const response = await notificationApiRequest<CampaignListResult & { success: boolean }>(
    `/api/campaigns?${params.toString()}`,
  );
  return response;
}

export async function getCampaign(id: string): Promise<CampaignDetails> {
  return notificationApiRequest<CampaignDetails>(`/api/campaigns/${encodeURIComponent(id)}`);
}

export async function getCampaignReport(): Promise<CampaignReport> {
  const response = await notificationApiRequest<{
    success: boolean;
    report: CampaignReport;
  }>("/api/campaigns/reports");
  return response.report;
}

export async function createCampaign(
  input: CreateCampaignInput,
): Promise<{ groupId: string; campaigns: MessagingCampaign[] }> {
  if (input.action !== "draft" && input.createLanguageCopies && input.targetType === "topic") {
    throw new Error("Choose a user segment for language copies.");
  }
  if (input.action !== "draft" && input.confirmedProductionSend !== true) {
    throw new Error("Confirm the campaign audience before publishing or scheduling.");
  }
  return notificationApiRequest("/api/campaigns", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function duplicateCampaign(id: string): Promise<MessagingCampaign> {
  const response = await notificationApiRequest<{
    success: boolean;
    campaign: MessagingCampaign;
  }>(`/api/campaigns/${encodeURIComponent(id)}/duplicate`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  return response.campaign;
}

export async function sendCampaignAgain(
  id: string,
  confirmedProductionSend: boolean,
  requestId?: string,
): Promise<MessagingCampaign> {
  if (confirmedProductionSend !== true) throw new Error("Confirm the audience before resending.");
  const response = await notificationApiRequest<{
    success: boolean;
    campaign: MessagingCampaign;
  }>(`/api/campaigns/${encodeURIComponent(id)}/send`, {
    method: "POST",
    body: JSON.stringify({ confirmedProductionSend, requestId }),
  });
  return response.campaign;
}

export async function cancelCampaign(id: string): Promise<void> {
  await notificationApiRequest(`/api/campaigns/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function deleteCampaign(id: string): Promise<void> {
  await notificationApiRequest(`/api/campaigns/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function sendCampaignTest(input: {
  token: string;
  title: string;
  message: string;
  imageUrl?: string | null;
  channelId: string;
  soundEnabled: boolean;
  customData: Array<{ key: string; value: string }>;
}): Promise<{
  successCount: number;
  failureCount: number;
  messageId: string | null;
  error: string | null;
}> {
  const response = await notificationApiRequest<{
    success: boolean;
    successCount?: number;
    failureCount?: number;
    messageId?: string | null;
    error?: string | null;
  }>("/api/campaigns/test", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (!response.success) {
    throw new Error(response.error || "The test message could not be sent.");
  }
  return {
    successCount: response.successCount || 0,
    failureCount: response.failureCount || 0,
    messageId: response.messageId || null,
    error: response.error || null,
  };
}
