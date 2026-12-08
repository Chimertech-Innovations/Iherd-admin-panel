import { auth } from "@/lib/firebase";
import { supabase } from "@/lib/supabase";
import { getApiBaseUrlSync } from "@/lib/apiClient";

export type NotificationRole = "farmer" | "veterinarian" | "seller";
export type NotificationLanguage = "en" | "ta" | "hi";
export type NotificationStatus =
  "Draft" | "Scheduled" | "Processing" | "Sent" | "Partially Failed" | "Failed" | "Cancelled";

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

export type CampaignLanguage = "en" | "hi" | "ta" | "all";
export type CampaignAction = "publish" | "schedule" | "draft";
export type CampaignStatus =
  "Draft" | "Scheduled" | "Sending" | "Completed" | "Failed" | "Cancelled";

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
  failed: number;
  cancelled: number;
  sendsCount: number;
  estimatedAudience: number;
  failureCount: number;
}

async function getAccessToken(): Promise<string | null> {
  if (supabase) {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw new Error(error.message || "Could not read the admin session.");
    if (data.session?.access_token) return data.session.access_token;
  }

  const firebaseUser = auth.currentUser;
  if (firebaseUser) return firebaseUser.getIdToken();
  return null;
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

function redactDevPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactDevPayload);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      /token|base64|secret|authorization/i.test(key) ? "[redacted]" : redactDevPayload(entry),
    ]),
  );
}

export async function notificationApiRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const baseUrl = getApiBaseUrlSync().replace(/\/$/, "");
  const token = await getAccessToken();
  const allowLocalBypass = canUseLocalDevBypass(baseUrl);
  if (!token && !allowLocalBypass) {
    throw new Error("Your admin session has expired. Sign in again.");
  }
  const method = options.method || "GET";
  let payload: unknown;
  if (typeof options.body === "string") {
    try {
      payload = JSON.parse(options.body);
    } catch {
      payload = "[unparsed request body]";
    }
  }
  if (import.meta.env.DEV) {
    console.debug("[Notification API] Request", {
      method,
      path,
      payload: redactDevPayload(payload),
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
      body,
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

export async function sendPushNotification(notificationId: string): Promise<{
  success: boolean;
  status: NotificationStatus;
  targetCount: number;
  acceptedCount: number;
  failedCount: number;
  error?: string;
}> {
  return notificationApiRequest(
    `/api/admin/push-notifications/${encodeURIComponent(notificationId)}/send`,
    { method: "POST", body: JSON.stringify({}) },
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
): Promise<MessagingCampaign> {
  const response = await notificationApiRequest<{
    success: boolean;
    campaign: MessagingCampaign;
  }>(`/api/campaigns/${encodeURIComponent(id)}/send`, {
    method: "POST",
    body: JSON.stringify({ confirmedProductionSend }),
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
