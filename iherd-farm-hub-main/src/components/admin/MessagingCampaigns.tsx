import { CardLoader } from "@/components/ui/card";
import { ScheduleCsv } from "@/components/admin/ScheduleCsv";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  Filter,
  ImagePlus,
  LoaderCircle,
  MessageSquareText,
  MoreHorizontal,
  Plus,
  Search,
  Send,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  CampaignLanguage,
  CampaignStatus,
  CampaignVariant,
  CreateCampaignInput,
  MessagingCampaign,
  NotificationAuthNetworkError,
  cancelCampaign,
  createCampaign,
  deleteCampaign,
  duplicateCampaign,
  getCampaign,
  getCampaignReport,
  listCampaigns,
  sendCampaignAgain,
  sendCampaignTest,
  uploadPushNotificationImage,
} from "@/lib/pushNotificationApi";
import { isProductionProject, projectId } from "@/lib/firebase";

type MessagingTab = "campaigns" | "reports";
type CampaignTargetType = "segment" | "topic";
type DeliveryChoice = "now" | "scheduled";
function testMessageBody(body: string, code?: string) {
  const message = code ? `[${code}] ${body.trim()}` : body.trim();
  return message.length <= 3000 ? message : null;
}
type CampaignAction = "publish" | "schedule" | "draft";
type CopyLanguage = Exclude<CampaignLanguage, "all">;
type CampaignCopy = Record<CopyLanguage, CampaignVariant>;
type CustomDataRow = { key: string; value: string };

const LANGUAGE_OPTIONS: Array<{
  code: Exclude<CampaignLanguage, "all">;
  label: string;
}> = [
  { code: "en", label: "English" },
  { code: "hi", label: "Hindi" },
  { code: "ta", label: "Tamil" },
  { code: "id", label: "Indonesian" },
  { code: "kn", label: "Kannada" },
  { code: "pa", label: "Punjabi" },
  { code: "mr", label: "Marathi" },
];

const STATUS_OPTIONS: Array<CampaignStatus | "All"> = [
  "All",
  "Draft",
  "Scheduled",
  "Sending",
  "Unconfirmed",
  "Completed",
  "Failed",
  "Cancelled",
];

const EMPTY_COPIES = Object.fromEntries(
  LANGUAGE_OPTIONS.map(({ code }) => [
    code,
    { language: code, title: "", message: "", imageUrl: "" },
  ]),
) as CampaignCopy;

function isHttpImageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

const LIGHT_INPUT =
  "border border-gray-300 bg-white text-black placeholder:text-gray-500 focus-visible:ring-2 focus-visible:ring-blue-500";
const PAGE_SIZE = 25;

function getCampaignStatus(status: string): CampaignStatus {
  if (status === "Sent" || status === "sent") return "Completed";
  if (status === "Processing" || status === "sending") return "Sending";
  if (status === "Partially Failed" || status === "failed") return "Failed";
  if (status === "unconfirmed") return "Unconfirmed";
  if (status === "draft") return "Draft";
  if (status === "scheduled") return "Scheduled";
  if (status === "cancelled") return "Cancelled";
  if (STATUS_OPTIONS.includes(status as CampaignStatus)) return status as CampaignStatus;
  return "Draft";
}

function statusStyle(status: CampaignStatus): string {
  switch (status) {
    case "Completed":
      return "border-green-200 bg-green-50 text-green-700";
    case "Scheduled":
      return "border-blue-200 bg-blue-50 text-blue-700";
    case "Unconfirmed":
    case "Sending":
      return "border-amber-200 bg-amber-50 text-amber-700";
    case "Failed":
      return "border-red-200 bg-red-50 text-red-700";
    case "Draft":
    case "Cancelled":
      return "border-gray-200 bg-gray-100 text-gray-600";
    default:
      return "border-gray-200 bg-gray-100 text-gray-600";
  }
}

function formatCampaignDate(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  })
    .formatToParts(date)
    .reduce<Record<string, string>>((result, part) => {
      if (part.type !== "literal") result[part.type] = part.value;
      return result;
    }, {});
  return `${parts.month} ${parts.day}, ${parts.year} ${parts.hour}:${parts.minute}:${parts.second} ${parts.dayPeriod}`;
}

function indiaToday(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .formatToParts(new Date())
    .reduce<Record<string, string>>((result, part) => {
      if (part.type !== "literal") result[part.type] = part.value;
      return result;
    }, {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function indiaTimeNow(): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .formatToParts(new Date())
    .reduce<Record<string, string>>((result, part) => {
      if (part.type !== "literal") result[part.type] = part.value;
      return result;
    }, {});
  return `${parts.hour}:${parts.minute}`;
}

function indiaDateTime(value?: string | null): { date: string; time: string } {
  if (!value) return { date: "", time: "" };
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return { date: "", time: "" };
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .formatToParts(parsed)
    .reduce<Record<string, string>>((result, part) => {
      if (part.type !== "literal") result[part.type] = part.value;
      return result;
    }, {});
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

function scheduledIndiaTimeToIso(date: string, time: string): string {
  if (!date || !time) throw new Error("Choose a date and time.");
  const value = new Date(`${date}T${time}:00+05:30`);
  if (Number.isNaN(value.getTime()) || value.getTime() < Date.now() + 60 * 1000) {
    throw new Error("Choose a time at least one minute in the future in India Time.");
  }
  return value.toISOString();
}

function targetLabel(campaign: MessagingCampaign): string {
  if (campaign.targetType === "topic") return campaign.targetTopic || "Topic";
  if (campaign.targetTopic === "all_users") return "All users";
  const match = LANGUAGE_OPTIONS.find(({ code }) => campaign.targetTopic === `all_users_${code}`);
  return match ? `All users · ${match.label}` : "Unknown audience";
}

function formatCount(value?: number | null, estimated = false): string {
  if (value == null) return "—";
  const formatted = value.toLocaleString();
  return estimated ? `${formatted} est.` : formatted;
}

function campaignStart(campaign: MessagingCampaign): string | null {
  return campaign.scheduledAt || campaign.sentAt || null;
}

function campaignEnd(campaign: MessagingCampaign) {
  return campaign.cancelledAt || campaign.completedAt || campaign.sentAt || null;
}

function getInitialCopies(title: string, message: string, imageUrl: string): CampaignCopy {
  return {
    ...EMPTY_COPIES,
    en: { language: "en", title, message, imageUrl },
  };
}

function ErrorMessage({ children }: { children: string }) {
  return (
    <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
      {children}
    </p>
  );
}

export function MessagingCampaigns() {
  const submission = useRef<string | null>(null);
  const resendIds = useRef(new Map<string, string>());
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<MessagingTab>("campaigns");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<CampaignStatus | "All">("All");
  const [targetFilter, setTargetFilter] = useState("");
  const [fromFilter, setFromFilter] = useState("");
  const [toFilter, setToFilter] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [sort, setSort] = useState<"updatedAt:asc" | "updatedAt:desc">("updatedAt:desc");
  const [page, setPage] = useState(1);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerStep, setComposerStep] = useState(0);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [detailId, setDetailId] = useState<string | null>(null);
  const [pendingConfirmation, setPendingConfirmation] = useState<
    | { kind: "publish"; action: "publish" | "schedule" }
    | { kind: "send-again"; campaign: MessagingCampaign }
    | { kind: "delete"; campaign: MessagingCampaign }
    | null
  >(null);
  const [busy, setBusy] = useState(false);

  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [notificationName, setNotificationName] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [copyImageFiles, setCopyImageFiles] = useState<Partial<Record<CopyLanguage, File | null>>>({
    en: null,
    hi: null,
    ta: null,
  });
  const [copiesInOtherLanguages, setCopiesInOtherLanguages] = useState(false);
  const [copies, setCopies] = useState<CampaignCopy>(EMPTY_COPIES);
  const [copyTab, setCopyTab] = useState<Exclude<CampaignLanguage, "all">>("en");
  const [targetType, setTargetType] = useState<CampaignTargetType>("segment");
  const [language, setLanguage] = useState<CampaignLanguage>("all");
  const [topic, setTopic] = useState("");
  const [deliveryChoice, setDeliveryChoice] = useState<DeliveryChoice>("now");
  const [scheduleDate, setScheduleDate] = useState("");
  const [scheduleTime, setScheduleTime] = useState("");
  const [channelId, setChannelId] = useState("iherd_updates");
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [customData, setCustomData] = useState<CustomDataRow[]>([]);
  const [testToken, setTestToken] = useState("");
  const [testBusy, setTestBusy] = useState(false);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const copyImageInputRef = useRef<HTMLInputElement>(null);

  const filters = useMemo(
    () => ({
      search,
      status: statusFilter,
      target: targetFilter,
      from: fromFilter,
      to: toFilter,
      sort,
      page,
      pageSize: PAGE_SIZE,
    }),
    [search, statusFilter, targetFilter, fromFilter, toFilter, sort, page],
  );
  const { user } = useAuth();
  const campaignQuery = useQuery({
    queryKey: ["campaigns", user?.uid, filters],
    enabled: activeTab === "campaigns",
    meta: { silentRefresh: true, inlineError: true },
    queryFn: () => listCampaigns(filters),
    refetchInterval: 5000,
    refetchOnWindowFocus: true,
  });
  const reportQuery = useQuery({
    queryKey: ["campaign-report", user?.uid],
    enabled: activeTab === "reports",
    meta: { silentRefresh: true, inlineError: true },
    queryFn: getCampaignReport,
    refetchInterval: 60000,
    refetchOnWindowFocus: true,
  });
  const { data: campaignPage, isLoading: campaignsLoading } = campaignQuery;
  const { data: report, isLoading: reportLoading } = reportQuery;
  const activeQuery = activeTab === "campaigns" ? campaignQuery : reportQuery;
  const showCached =
    activeQuery.error instanceof NotificationAuthNetworkError && activeQuery.data !== undefined;
  const {
    data: detail,
    isLoading: detailLoading,
    error: detailError,
  } = useQuery({
    queryKey: ["campaign-detail", user?.uid, detailId],
    meta: { silentRefresh: true },
    queryFn: () => getCampaign(detailId as string),
    enabled: Boolean(detailId),
    refetchInterval: detailId ? 5000 : false,
  });

  const campaigns = campaignPage?.campaigns || [];
  const totalPages = campaignPage?.totalPages || 1;
  const selectedCopy = copies[copyTab];
  const previewTitle = copiesInOtherLanguages ? copies[copyTab].title : title;
  const previewMessage = copiesInOtherLanguages ? copies[copyTab].message : message;
  const previewImage = copiesInOtherLanguages ? copies[copyTab].imageUrl : imageUrl;
  const previewImageFile = copiesInOtherLanguages ? copyImageFiles[copyTab] : imageFile;
  const includedCopies = LANGUAGE_OPTIONS.filter(
    ({ code }) =>
      ["en", "hi", "ta"].includes(code) ||
      copies[code].title.trim() ||
      copies[code].message.trim() ||
      copies[code].imageUrl?.trim() ||
      copyImageFiles[code],
  );
  const audienceDescription =
    targetType === "topic"
      ? `topic "${topic.trim()}"${copiesInOtherLanguages ? ` (${includedCopies.length} copies to the same topic)` : ""}`
      : copiesInOtherLanguages
        ? `${includedCopies.map((c) => c.label).join(", ")} subscribers (one copy per language)`
        : language === "all"
          ? "all subscribed devices (all_users)"
          : `all subscribers to all_users_${language}`;

  const invalidateCampaignData = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["campaigns"] }),
      queryClient.invalidateQueries({ queryKey: ["campaign-report"] }),
    ]);
  };

  const resetComposer = () => {
    submission.current = null;
    setComposerStep(0);
    setEditingGroupId(null);
    setFieldErrors({});
    setTitle("");
    setMessage("");
    setNotificationName("");
    setImageUrl("");
    setImageFile(null);
    setCopiesInOtherLanguages(false);
    setCopies(EMPTY_COPIES);
    setCopyImageFiles({ en: null, hi: null, ta: null });
    setCopyTab("en");
    setTargetType("segment");
    setLanguage("all");
    setTopic("");
    setDeliveryChoice("now");
    setScheduleDate("");
    setScheduleTime("");
    setChannelId("iherd_updates");
    setSoundEnabled(true);
    setCustomData([]);
    setTestToken("");
  };

  const openComposer = () => {
    resetComposer();
    setComposerOpen(true);
  };

  const openCampaignEditor = async (campaign: MessagingCampaign, initialStep = 0) => {
    setBusy(true);
    try {
      const details = await getCampaign(campaign.id);
      const selected = details.campaign;
      const group = details.groupCampaigns?.length ? details.groupCampaigns : [selected];
      const languageCopies = group.filter((entry) =>
        LANGUAGE_OPTIONS.some(({ code }) => code === entry.language),
      );
      const isMultiLanguage = languageCopies.length > 1;
      const nextCopies: CampaignCopy = { ...EMPTY_COPIES };
      for (const entry of languageCopies) {
        const code = entry.language as Exclude<CampaignLanguage, "all">;
        nextCopies[code] = {
          language: code,
          title: entry.title || "",
          message: entry.message || "",
          imageUrl: entry.imageUrl || "",
        };
      }

      resetComposer();
      setEditingGroupId(selected.groupId);
      setCopiesInOtherLanguages(isMultiLanguage);
      setCopies(nextCopies);
      setCopyImageFiles({ en: null, hi: null, ta: null });
      setCopyTab("en");
      setTitle(selected.title || "");
      setMessage(selected.message || "");
      setNotificationName(selected.notificationName || "");
      setImageUrl(selected.imageUrl || "");
      const segment = selected.targetType === "segment";
      const locale = LANGUAGE_OPTIONS.find(
        ({ code }) => selected.targetTopic === `all_users_${code}`,
      );
      if (segment && !isMultiLanguage && selected.targetTopic !== "all_users" && !locale) {
        throw new Error(
          "This campaign's audience could not be verified. Select an explicit audience in a new campaign.",
        );
      }
      setTargetType(segment ? "segment" : "topic");
      setLanguage(segment ? (locale?.code ?? "all") : selected.language);
      setTopic(selected.targetType === "topic" ? selected.targetTopic || "" : "");
      setDeliveryChoice(
        getCampaignStatus(selected.status) === "Scheduled" || selected.deliveryType === "scheduled"
          ? "scheduled"
          : "now",
      );
      const localSchedule = selected.scheduledLocal
        ? {
            date: selected.scheduledLocal.slice(0, 10),
            time: selected.scheduledLocal.slice(11, 16),
          }
        : indiaDateTime(selected.scheduledAt);
      setScheduleDate(localSchedule.date);
      setScheduleTime(localSchedule.time);
      setChannelId(selected.channelId || "iherd_updates");
      setSoundEnabled(selected.soundEnabled !== false);
      setCustomData(
        selected.customDataRows?.length
          ? selected.customDataRows
          : Object.entries(selected.customData || {}).map(([key, value]) => ({ key, value })),
      );
      setComposerStep(initialStep);
      setDetailId(null);
      setComposerOpen(true);
    } catch (requestError) {
      toast.error(
        requestError instanceof Error ? requestError.message : "Could not load this campaign.",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleImageFile = (
    event: ChangeEvent<HTMLInputElement>,
    copyLanguage?: Exclude<CampaignLanguage, "all">,
  ) => {
    const file = event.target.files?.[0] || null;
    if (file && file.size > 5 * 1024 * 1024) {
      toast.error("Notification images must be 5 MB or smaller.");
      event.target.value = "";
      return;
    }
    if (copyLanguage) {
      setCopies((current) => ({
        ...current,
        [copyLanguage]: {
          ...current[copyLanguage],
          imageUrl: file ? "" : current[copyLanguage].imageUrl,
        },
      }));
      setCopyImageFiles((current) => ({ ...current, [copyLanguage]: file }));
    } else {
      setImageFile(file);
      if (file) setImageUrl("");
    }
  };

  const updateCopy = (
    copyLanguage: Exclude<CampaignLanguage, "all">,
    field: "title" | "message" | "imageUrl",
    value: string,
  ) => {
    setCopies((current) => ({
      ...current,
      [copyLanguage]: { ...current[copyLanguage], [field]: value },
    }));
    if (field === "imageUrl") {
      setCopyImageFiles((current) => ({ ...current, [copyLanguage]: null }));
    }
  };

  const toggleLanguageCopies = (enabled: boolean) => {
    if (enabled) {
      setCopies(getInitialCopies(title, message, imageUrl));
      setCopyImageFiles({ en: imageFile, hi: null, ta: null });
      setCopiesInOtherLanguages(true);
      return;
    }
    setTitle(copies.en.title);
    setMessage(copies.en.message);
    setImageUrl(copies.en.imageUrl || "");
    setImageFile(copyImageFiles.en ?? null);
    setCopiesInOtherLanguages(false);
  };

  const uploadImages = async () => {
    if (copiesInOtherLanguages) {
      const entries = await Promise.all(
        includedCopies.map(async ({ code }) => {
          const imageFile = copyImageFiles[code];
          return {
            language: code,
            title: copies[code].title.trim(),
            message: copies[code].message.trim(),
            imageUrl: imageFile
              ? await uploadPushNotificationImage(imageFile)
              : copies[code].imageUrl?.trim() || null,
          };
        }),
      );
      return entries;
    }
    return {
      title: title.trim(),
      message: message.trim(),
      imageUrl: imageFile ? await uploadPushNotificationImage(imageFile) : imageUrl.trim() || null,
    };
  };

  const requestTestMessage = async (code?: string) => {
    const testTitle = copiesInOtherLanguages ? selectedCopy.title : title;
    const testBody = copiesInOtherLanguages ? selectedCopy.message : message;
    const testImage = copiesInOtherLanguages ? selectedCopy.imageUrl : imageUrl;
    if (!testToken.trim() || !testTitle.trim() || !testBody.trim()) {
      toast.error("Enter a test FCM token, title, and message first.");
      return;
    }
    const testMessage = testMessageBody(testBody, code);
    if (!testMessage) {
      toast.error("Shorten the message to 2,991 characters to include a test code.");
      return false;
    }
    setTestBusy(true);
    try {
      const selectedFile = copiesInOtherLanguages ? copyImageFiles[copyTab] : imageFile;
      const uploadedImage = selectedFile
        ? await uploadPushNotificationImage(selectedFile)
        : testImage?.trim() || null;
      const result = await sendCampaignTest({
        token: testToken.trim(),
        title: testTitle.trim(),
        message: testMessage,
        imageUrl: uploadedImage,
        channelId,
        soundEnabled,
        customData: customData.filter((row) => row.key.trim()),
      });
      if (result.successCount !== 1 || result.failureCount !== 0) {
        throw new Error(result.error || "FCM did not confirm acceptance.");
      }
      toast.success(
        result.messageId
          ? `FCM accepted the test message (${result.messageId}).`
          : "FCM accepted the test message.",
      );
      return true;
    } catch (requestError) {
      toast.error(requestError instanceof Error ? requestError.message : "The test send failed.");
    } finally {
      setTestBusy(false);
    }
  };

  const validateStep = (currentStep: number): boolean => {
    setFieldErrors({});
    if (currentStep === 0) {
      if (copiesInOtherLanguages) {
        const missing = includedCopies.find(
          ({ code }) => !copies[code].title.trim() || !copies[code].message.trim(),
        );
        if (missing) {
          const errors: Record<string, string> = {};
          if (!copies[missing.code].title.trim()) errors[`${missing.label} title`] = "Required.";
          if (!copies[missing.code].message.trim()) errors[`${missing.label} body`] = "Required.";
          setFieldErrors(errors);
          toast.error(`Add both a title and body for ${missing.label}.`);
          setCopyTab(missing.code);
          return false;
        }
      } else if (!title.trim() || !message.trim()) {
        setFieldErrors({
          ...(!title.trim() ? { Title: "A title is required when publishing or scheduling." } : {}),
          ...(!message.trim() ? { Text: "Text is required when publishing or scheduling." } : {}),
        });
        toast.error("Enter a notification title and text.");
        return false;
      }
      if (imageUrl.trim() && !isHttpImageUrl(imageUrl.trim())) {
        setFieldErrors({ Image: "Enter a public HTTP or HTTPS image URL." });
        toast.error("Notification image URLs must use HTTP or HTTPS.");
        return false;
      }
      if (
        copiesInOtherLanguages &&
        LANGUAGE_OPTIONS.some(
          ({ code }) =>
            copies[code].imageUrl?.trim() && !isHttpImageUrl(copies[code].imageUrl.trim()),
        )
      ) {
        setFieldErrors({ Image: "Every image must use a public HTTP or HTTPS URL." });
        toast.error("Every notification image URL must use HTTP or HTTPS.");
        return false;
      }
    }
    if (currentStep === 1 && targetType === "topic" && copiesInOtherLanguages) {
      toast.error("Choose a user segment for language copies.");
      return false;
    }
    if (currentStep === 1 && targetType === "topic" && !topic.trim()) {
      setFieldErrors({ Topic: "Enter an FCM topic name." });
      toast.error("Enter a topic name.");
      return false;
    }
    if (currentStep === 2 && deliveryChoice === "scheduled") {
      try {
        scheduledIndiaTimeToIso(scheduleDate, scheduleTime);
      } catch (requestError) {
        const errorMessage =
          requestError instanceof Error ? requestError.message : "Choose a future time.";
        setFieldErrors({ Schedule: errorMessage });
        toast.error(errorMessage);
        return false;
      }
    }
    if (currentStep === 3) {
      const duplicateKeys = new Set<string>();
      for (const row of customData) {
        const key = row.key.trim();
        if (!key) continue;
        if (key.toLowerCase() === "route") {
          setFieldErrors({ "Custom data": 'The key "route" is reserved; use "destination".' });
          toast.error('The custom data key "route" is reserved. Use "destination" instead.');
          return false;
        }
        if (duplicateKeys.has(key)) {
          setFieldErrors({ "Custom data": `The key "${key}" is duplicated.` });
          toast.error(`The custom data key "${key}" is duplicated.`);
          return false;
        }
        duplicateKeys.add(key);
      }
    }
    return true;
  };

  const saveCampaign = async (action: CampaignAction, confirmedProductionSend: boolean) => {
    setFieldErrors({});
    if (action !== "draft") {
      for (let step = 0; step <= 3; step += 1) {
        if (!validateStep(step)) {
          setComposerStep(step);
          return;
        }
      }
      if (action === "schedule" && deliveryChoice !== "scheduled") {
        setComposerStep(2);
        setFieldErrors({ Schedule: "Choose Scheduled before saving a schedule." });
        toast.error("Choose Scheduled before saving a schedule.");
        return;
      }
    }
    setBusy(true);
    try {
      const copyPayload = await uploadImages();
      let scheduleIso: string | undefined;
      if (action === "schedule") {
        scheduleIso = scheduledIndiaTimeToIso(scheduleDate, scheduleTime);
      } else if (
        action === "draft" &&
        deliveryChoice === "scheduled" &&
        scheduleDate &&
        scheduleTime
      ) {
        try {
          scheduleIso = scheduledIndiaTimeToIso(scheduleDate, scheduleTime);
        } catch {
          scheduleIso = undefined;
        }
      }
      const input: CreateCampaignInput = {
        requestId: (submission.current ??= crypto.randomUUID()),
        action,
        groupId: editingGroupId || undefined,
        deliveryType: deliveryChoice === "scheduled" ? "scheduled" : "immediate",
        ...(!copiesInOtherLanguages && copyPayload && !Array.isArray(copyPayload)
          ? copyPayload
          : {}),
        notificationName: notificationName.trim(),
        targetType,
        topic: targetType === "topic" ? topic.trim() : undefined,
        language: copiesInOtherLanguages ? "all" : language,
        createLanguageCopies: copiesInOtherLanguages,
        variants: copiesInOtherLanguages ? (copyPayload as CampaignVariant[]) : undefined,
        scheduledAt: scheduleIso,
        scheduledLocal:
          deliveryChoice === "scheduled" && scheduleDate && scheduleTime
            ? `${scheduleDate}T${scheduleTime}`
            : undefined,
        timeZone: deliveryChoice === "scheduled" ? "Asia/Kolkata" : undefined,
        channelId: channelId.trim() || "iherd_updates",
        soundEnabled,
        customData: action === "draft" ? customData : customData.filter((row) => row.key.trim()),
        confirmedProductionSend,
      };
      const result = await createCampaign(input);
      await invalidateCampaignData();
      const failedCount = result.campaigns.filter(
        (campaign) => getCampaignStatus(campaign.status) === "Failed",
      ).length;
      if (action === "draft") {
        toast.success("Campaign saved as a draft.");
      } else if (action === "schedule") {
        toast.success("Campaign scheduled.");
      } else if (
        result.campaigns.some((campaign) => getCampaignStatus(campaign.status) === "Unconfirmed")
      ) {
        toast.warning("FCM acceptance is unconfirmed. Review campaign details before resending.");
      } else if (failedCount) {
        toast.error(`${failedCount} campaign copy/copies failed. Review campaign details.`);
      } else {
        toast.success("Campaign published.");
      }
      setComposerOpen(false);
      resetComposer();
    } catch (requestError) {
      const errorMessage =
        requestError instanceof Error ? requestError.message : "Could not save campaign.";
      const field = /schedule|time|past/i.test(errorMessage)
        ? "Schedule"
        : /topic|target/i.test(errorMessage)
          ? "Topic"
          : /image|https/i.test(errorMessage)
            ? "Image"
            : /channel/i.test(errorMessage)
              ? "Channel"
              : /custom|reserved|destination/i.test(errorMessage)
                ? "Custom data"
                : /body|text|message/i.test(errorMessage)
                  ? "Text"
                  : /title/i.test(errorMessage)
                    ? "Title"
                    : "Campaign";
      setFieldErrors({ [field]: errorMessage });
      if (field === "Schedule") setComposerStep(2);
      else if (field === "Topic") setComposerStep(1);
      else if (field === "Custom data" || field === "Channel") setComposerStep(3);
      else if (field !== "Campaign") setComposerStep(0);
      toast.error(errorMessage);
    } finally {
      setBusy(false);
    }
  };

  const requestPublish = (action: "publish" | "schedule") => {
    setPendingConfirmation({ kind: "publish", action });
  };

  const handleSendAgain = (campaign: MessagingCampaign) => {
    setPendingConfirmation({ kind: "send-again", campaign });
  };

  const confirmPendingAction = async () => {
    const action = pendingConfirmation;
    if (!action || busy) return;
    setPendingConfirmation(null);
    if (action.kind === "publish") {
      await saveCampaign(action.action, true);
      return;
    }
    setBusy(true);
    try {
      if (action.kind === "send-again") {
        const id = action.campaign.id;
        const requestId = resendIds.current.get(id) ?? crypto.randomUUID();
        resendIds.current.set(id, requestId);
        const copy = await sendCampaignAgain(id, true, requestId);
        resendIds.current.delete(id);
        if (
          (copy.copyStatuses ?? [copy.status]).every(
            (status) => getCampaignStatus(status) === "Completed",
          )
        ) {
          toast.success("FCM accepted the resend.");
        } else {
          toast.warning("Check the new campaign details before resending.");
        }
      } else {
        await deleteCampaign(action.campaign.id);
        toast.success("Campaign deleted.");
      }
      await invalidateCampaignData();
    } catch (requestError) {
      toast.error(
        requestError instanceof Error ? requestError.message : "The campaign action failed.",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDuplicate = async (campaign: MessagingCampaign) => {
    setBusy(true);
    try {
      await duplicateCampaign(campaign.id);
      toast.success("Campaign duplicated as a draft.");
      await invalidateCampaignData();
    } catch (requestError) {
      toast.error(
        requestError instanceof Error ? requestError.message : "Could not duplicate campaign.",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async (campaign: MessagingCampaign) => {
    setBusy(true);
    try {
      await cancelCampaign(campaign.id);
      toast.success("Scheduled campaign cancelled.");
      await invalidateCampaignData();
    } catch (requestError) {
      toast.error(
        requestError instanceof Error ? requestError.message : "Could not cancel campaign.",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (campaign: MessagingCampaign) => {
    setPendingConfirmation({ kind: "delete", campaign });
  };

  const updateFilters = (callback: () => void) => {
    callback();
    setPage(1);
  };

  const renderCampaignTable = () => {
    if (campaignQuery.isError && !showCached) return null;
    if (campaignsLoading && !campaignPage) {
      return (
        <div className="space-y-3 p-5" aria-label="Loading campaigns">
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className="h-14 animate-pulse rounded-lg bg-gray-100" />
          ))}
        </div>
      );
    }
    if (campaigns.length === 0) {
      return (
        <div className="px-6 py-16 text-center">
          <div className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-full bg-gray-100 text-gray-600">
            <MessageSquareText className="h-5 w-5" />
          </div>
          <h3 className="text-sm font-semibold text-black">No campaigns found</h3>
          <p className="mt-1 text-sm text-gray-600">
            Create a campaign or adjust your search and filters.
          </p>
        </div>
      );
    }

    return (
      <>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1120px] border-collapse text-left text-sm">
            <thead className="border-y border-gray-200 bg-gray-50 text-[13px] font-semibold text-black">
              <tr>
                <th className="px-5 py-3 font-semibold">Campaign</th>
                <th className="px-4 py-3 font-semibold">Start (IST)</th>
                <th className="px-4 py-3 font-semibold">End (IST)</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3 font-semibold">Target</th>
                <th className="px-4 py-3 font-semibold">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 hover:text-black"
                    onClick={() =>
                      setSort((current) =>
                        current === "updatedAt:desc" ? "updatedAt:asc" : "updatedAt:desc",
                      )
                    }
                  >
                    Last Updated
                    {sort === "updatedAt:desc" ? (
                      <ArrowDown className="h-3.5 w-3.5" />
                    ) : (
                      <ArrowUp className="h-3.5 w-3.5" />
                    )}
                  </button>
                </th>
                <th className="px-4 py-3 text-right font-semibold">FCM accepted</th>
                <th className="px-3 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 bg-white">
              {campaigns.map((campaign) => {
                const status = getCampaignStatus(campaign.status);
                return (
                  <tr
                    key={campaign.id}
                    className="cursor-pointer align-top transition-colors hover:bg-gray-50"
                    onClick={() => {
                      if (campaign.campaignType === "console" && status === "Draft") {
                        void openCampaignEditor(campaign);
                      } else {
                        setDetailId(campaign.id);
                      }
                    }}
                  >
                    <td className="max-w-[360px] px-5 py-4">
                      <div className="flex items-start gap-3">
                        <div className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-blue-50 text-blue-700">
                          <MessageSquareText className="h-4 w-4" />
                        </div>
                        <div className="min-w-0">
                          <p className="whitespace-pre-wrap break-words font-semibold leading-5 text-black">
                            {campaign.title}
                          </p>
                          <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-gray-600">
                            {campaign.message}
                          </p>
                          {(campaign.notificationName || campaign.groupId) && (
                            <p className="mt-1.5 truncate text-[11px] text-gray-600">
                              {campaign.notificationName || `Group ${campaign.groupId.slice(0, 8)}`}
                              {campaign.language && campaign.language !== "all"
                                ? ` · ${campaign.language.toUpperCase()}`
                                : ""}
                            </p>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-4 py-4 text-sm text-gray-600">
                      {formatCampaignDate(campaignStart(campaign))}
                    </td>
                    <td className="whitespace-nowrap px-4 py-4 text-sm text-gray-600">
                      {formatCampaignDate(campaignEnd(campaign))}
                    </td>
                    <td className="px-4 py-4">
                      <span
                        className={`inline-flex rounded-full border px-2.5 py-1 text-[11px] font-medium ${statusStyle(status)}`}
                      >
                        {status}
                      </span>
                    </td>
                    <td className="px-4 py-4">
                      <span
                        title={targetLabel(campaign)}
                        className="inline-flex max-w-[150px] items-center gap-2 truncate text-sm text-gray-600"
                      >
                        <Smartphone className="h-4 w-4 shrink-0 text-blue-600" />
                        <span className="truncate">{targetLabel(campaign)}</span>
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-4 text-sm text-gray-600">
                      {formatCampaignDate(campaign.updatedAt)}
                    </td>
                    <td className="px-4 py-4 text-right text-sm text-gray-600">
                      <span
                        title={
                          campaign.fcmMessageId
                            ? "FCM accepted the topic request. Recipient count unavailable."
                            : undefined
                        }
                      >
                        {campaign.fcmMessageId ? "Topic request" : formatCount(campaign.sendsCount)}
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            disabled={busy}
                            aria-label={`Actions for ${campaign.title}`}
                            className="h-8 w-8 text-gray-600 hover:bg-gray-50 hover:text-black"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <MoreHorizontal className="h-4 w-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align="end"
                          className="w-44 border-gray-200 bg-white text-black shadow-none"
                        >
                          {campaign.campaignType === "console" && status === "Draft" && (
                            <DropdownMenuItem onSelect={() => void openCampaignEditor(campaign)}>
                              <Copy className="h-4 w-4" /> Edit
                            </DropdownMenuItem>
                          )}
                          {campaign.campaignType === "console" && status === "Draft" && (
                            <DropdownMenuItem onSelect={() => void openCampaignEditor(campaign, 4)}>
                              <Send className="h-4 w-4" /> Publish now
                            </DropdownMenuItem>
                          )}
                          {campaign.campaignType === "console" && status === "Scheduled" && (
                            <DropdownMenuItem onSelect={() => void openCampaignEditor(campaign, 2)}>
                              <CalendarDays className="h-4 w-4" /> Edit schedule
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuItem onSelect={() => void handleDuplicate(campaign)}>
                            <Copy className="h-4 w-4" /> Duplicate
                          </DropdownMenuItem>
                          {["Completed", "Failed", "Cancelled"].includes(status) && (
                            <DropdownMenuItem onSelect={() => void handleSendAgain(campaign)}>
                              <Send className="h-4 w-4" /> Send again
                            </DropdownMenuItem>
                          )}
                          {status === "Scheduled" && (
                            <DropdownMenuItem
                              className="text-amber-600 focus:text-amber-600"
                              onSelect={() => void handleCancel(campaign)}
                            >
                              <X className="h-4 w-4" /> Cancel
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            className="text-red-700 focus:text-red-700"
                            onSelect={() => void handleDelete(campaign)}
                          >
                            <Trash2 className="h-4 w-4" /> Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-200 px-5 py-3 text-sm text-gray-600">
          <span>
            {campaignPage?.total || 0} campaigns · page {page} of {totalPages}
          </span>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => setPage((current) => Math.max(1, current - 1))}
              className="border-gray-300 bg-white text-black hover:bg-gray-50"
            >
              <ChevronLeft className="h-3.5 w-3.5" /> Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={page >= totalPages}
              onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
              className="border-gray-300 bg-white text-black hover:bg-gray-50"
            >
              Next <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </>
    );
  };

  return (
    <div
      className="-mx-4 min-h-[calc(100vh-4rem)] bg-white px-4 pb-4 font-sans text-sm text-black md:-mx-6 md:px-6 lg:-mx-8 lg:px-8"
      style={{
        fontFamily:
          'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans Tamil", "Noto Sans Devanagari", sans-serif',
      }}
    >
      <div className="mx-auto max-w-[1500px] space-y-6">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="mb-1 text-xs font-medium uppercase tracking-[0.18em] text-gray-600">
              Firebase Cloud Messaging
            </p>
            <h1 className="text-3xl font-semibold tracking-tight text-black">Messaging</h1>
          </div>
          <div className="flex items-center gap-1 rounded-lg border border-gray-200 bg-white p-1">
            {(["campaigns", "reports"] as const).map((tab) => (
              <button
                type="button"
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={`rounded-md px-4 py-2 text-sm font-medium capitalize transition-colors ${
                  activeTab === tab ? "bg-blue-50 text-blue-700" : "text-gray-600 hover:text-black"
                }`}
              >
                {tab === "campaigns" ? "Campaigns" : "Reports"}
              </button>
            ))}
          </div>
        </header>

        {activeQuery.isError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-900"
          >
            <div>
              <p>{activeQuery.error.message}</p>
              {showCached && <p>Showing the last successful update. Data may be outdated.</p>}
            </div>
            <Button
              variant="outline"
              disabled={activeQuery.isFetching}
              onClick={() => void activeQuery.refetch()}
            >
              {activeQuery.isFetching ? "Retrying…" : "Retry"}
            </Button>
          </div>
        )}
        {activeTab === "campaigns" ? (
          <section className="overflow-hidden rounded-md border border-gray-200 bg-white shadow-none">
            <div className="flex flex-wrap items-center gap-3 p-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => setFilterOpen(true)}
                className="border-gray-300 bg-white text-black hover:bg-gray-50"
              >
                <Filter className="h-4 w-4" /> Filter campaigns
              </Button>
              <div className="relative min-w-[240px] flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-600" />
                <Input
                  value={search}
                  onChange={(event) => updateFilters(() => setSearch(event.target.value))}
                  placeholder="Search by campaign name, description…"
                  aria-label="Search campaigns by title, body, or internal name"
                  className={`h-10 pl-9 ${LIGHT_INPUT}`}
                />
              </div>
              <ScheduleCsv refresh={invalidateCampaignData} />
              <Button
                type="button"
                onClick={openComposer}
                className="bg-blue-600 text-white hover:bg-blue-700"
              >
                <Plus className="h-4 w-4" /> New campaign
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-gray-200 px-4 py-2.5">
              <span className="text-xs text-gray-600">Status</span>
              <select
                value={statusFilter}
                onChange={(event) =>
                  updateFilters(() => setStatusFilter(event.target.value as CampaignStatus | "All"))
                }
                className="h-8 rounded-md border border-gray-300 bg-white px-2 text-sm text-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                aria-label="Filter campaigns by status"
              >
                {STATUS_OPTIONS.map((status) => (
                  <option key={status} value={status}>
                    {status}
                  </option>
                ))}
              </select>
              {targetFilter && (
                <span className="rounded-full border border-gray-300 px-2.5 py-1 text-[11px] text-gray-600">
                  Target: {targetFilter}
                </span>
              )}
              {(fromFilter || toFilter) && (
                <span className="rounded-full border border-gray-300 px-2.5 py-1 text-[11px] text-gray-600">
                  Date range applied
                </span>
              )}
            </div>
            {renderCampaignTable()}
          </section>
        ) : reportQuery.isError && !showCached ? null : (
          <CampaignReports
            report={report}
            isLoading={reportLoading}
            onOpenCampaigns={() => setActiveTab("campaigns")}
          />
        )}
      </div>

      <CampaignFiltersDialog
        open={filterOpen}
        onOpenChange={setFilterOpen}
        targetFilter={targetFilter}
        fromFilter={fromFilter}
        toFilter={toFilter}
        onApply={(target, from, to) => {
          updateFilters(() => {
            setTargetFilter(target);
            setFromFilter(from);
            setToFilter(to);
          });
          setFilterOpen(false);
        }}
        onClear={() => {
          updateFilters(() => {
            setTargetFilter("");
            setFromFilter("");
            setToFilter("");
          });
        }}
      />

      <Dialog
        open={composerOpen}
        onOpenChange={(open) => {
          if (!busy) setComposerOpen(open);
        }}
      >
        <DialogContent className="max-h-[94vh] max-w-6xl overflow-y-auto rounded-md border-gray-300 bg-white p-0 text-black shadow-none">
          <DialogHeader className="border-b border-gray-200 px-6 py-5">
            <DialogTitle className="text-lg text-black">
              {editingGroupId ? "Edit campaign" : "New campaign"}
            </DialogTitle>
            <DialogDescription className="text-gray-600">
              Compose, target, schedule, and review your Android notification.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-0 lg:grid-cols-[minmax(0,1fr)_330px]">
            <div className="space-y-5 p-5 sm:p-6">
              <ComposerStepper step={composerStep} onStepChange={setComposerStep} />
              {composerStep > 0 && (
                <div className="space-y-2">
                  {[
                    `Notification · ${copiesInOtherLanguages ? "Language copies" : title || "Untitled"}`,
                    `Target · ${targetType === "segment" ? "App = iHerd (android)" : `Topic ${topic || "—"}`}`,
                    `Scheduling · ${deliveryChoice === "now" ? "Send now" : `${scheduleDate} ${scheduleTime} India Time`}`,
                    `Additional options · ${channelId || "iherd_updates"} · Sound ${soundEnabled ? "enabled" : "disabled"}`,
                  ]
                    .slice(0, composerStep)
                    .map((summary, index) => (
                      <button
                        type="button"
                        key={summary}
                        onClick={() => setComposerStep(index)}
                        className="flex w-full items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-2 text-left text-xs text-gray-600 hover:border-gray-400 hover:text-black"
                      >
                        <Check className="h-3.5 w-3.5 shrink-0 text-blue-600" />
                        {summary}
                      </button>
                    ))}
                </div>
              )}
              {Object.entries(fieldErrors).length > 0 && (
                <div className="space-y-1" role="alert">
                  {Object.entries(fieldErrors).map(([field, error]) => (
                    <ErrorMessage key={field}>{`${field}: ${error}`}</ErrorMessage>
                  ))}
                </div>
              )}
              <section className="space-y-4 rounded-lg border border-gray-200 bg-white p-4">
                {composerStep === 0 && (
                  <NotificationStep
                    title={title}
                    message={message}
                    notificationName={notificationName}
                    imageUrl={imageUrl}
                    imageFile={imageFile}
                    copiesInOtherLanguages={copiesInOtherLanguages}
                    copies={copies}
                    copyTab={copyTab}
                    copyImageFiles={copyImageFiles}
                    testToken={testToken}
                    busy={busy}
                    testBusy={testBusy}
                    imageInputRef={imageInputRef}
                    copyImageInputRef={copyImageInputRef}
                    onTitleChange={setTitle}
                    onMessageChange={setMessage}
                    onNameChange={setNotificationName}
                    onImageUrlChange={(value) => {
                      setImageUrl(value);
                      setImageFile(null);
                    }}
                    onImageFileChange={handleImageFile}
                    onCopiesToggle={toggleLanguageCopies}
                    onCopyTabChange={setCopyTab}
                    onCopyChange={updateCopy}
                    onTestTokenChange={setTestToken}
                    onSendTest={requestTestMessage}
                  />
                )}
                {composerStep === 1 && (
                  <TargetStep
                    targetType={targetType}
                    language={language}
                    topic={topic}
                    copiesInOtherLanguages={copiesInOtherLanguages}
                    onTargetTypeChange={setTargetType}
                    onLanguageChange={setLanguage}
                    onTopicChange={setTopic}
                  />
                )}
                {composerStep === 2 && (
                  <SchedulingStep
                    deliveryChoice={deliveryChoice}
                    date={scheduleDate}
                    time={scheduleTime}
                    onDeliveryChoiceChange={setDeliveryChoice}
                    onDateChange={setScheduleDate}
                    onTimeChange={setScheduleTime}
                  />
                )}
                {composerStep === 3 && (
                  <AdditionalOptionsStep
                    channelId={channelId}
                    soundEnabled={soundEnabled}
                    data={customData}
                    onChannelChange={setChannelId}
                    onSoundChange={setSoundEnabled}
                    onDataChange={setCustomData}
                  />
                )}
                {composerStep === 4 && (
                  <ReviewStep
                    title={copiesInOtherLanguages ? copies.en.title : title}
                    message={copiesInOtherLanguages ? copies.en.message : message}
                    targetLabel={audienceDescription}
                    languageLabel={
                      copiesInOtherLanguages
                        ? "Separate campaign rows for the included languages"
                        : language.toUpperCase()
                    }
                    scheduleLabel={
                      deliveryChoice === "scheduled"
                        ? `${scheduleDate} ${scheduleTime} (GMT+05:30) India Time`
                        : "Send now"
                    }
                    channelId={channelId}
                    soundEnabled={soundEnabled}
                  />
                )}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-200 pt-4">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={composerStep === 0 || busy}
                    onClick={() => setComposerStep((current) => Math.max(0, current - 1))}
                    className="border-gray-300 bg-white text-black hover:bg-gray-50"
                  >
                    <ChevronLeft className="h-4 w-4" /> Back
                  </Button>
                  {composerStep < 4 ? (
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void saveCampaign("draft", false)}
                        className="border-gray-300 bg-white text-black hover:bg-gray-50"
                      >
                        {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
                        Save as draft
                      </Button>
                      <Button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          if (validateStep(composerStep)) {
                            setComposerStep((current) => Math.min(4, current + 1));
                          }
                        }}
                        className="bg-blue-600 text-white hover:bg-blue-700"
                      >
                        Next <ChevronRight className="h-4 w-4" />
                      </Button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void saveCampaign("draft", false)}
                        className="border-gray-300 bg-white text-black hover:bg-gray-50"
                      >
                        {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
                        Save as draft
                      </Button>
                      {deliveryChoice === "scheduled" ? (
                        <Button
                          type="button"
                          disabled={busy}
                          onClick={() => requestPublish("schedule")}
                          className="bg-blue-600 text-white hover:bg-blue-700"
                        >
                          {busy ? (
                            <LoaderCircle className="h-4 w-4 animate-spin" />
                          ) : (
                            <CalendarDays className="h-4 w-4" />
                          )}
                          Schedule
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          disabled={busy}
                          onClick={() => requestPublish("publish")}
                          className="bg-blue-600 text-white hover:bg-blue-700"
                        >
                          {busy ? (
                            <LoaderCircle className="h-4 w-4 animate-spin" />
                          ) : (
                            <Send className="h-4 w-4" />
                          )}
                          Publish
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </section>
            </div>
            <div className="border-t border-gray-200 bg-gray-50 p-5 lg:border-l lg:border-t-0">
              <AndroidPreview
                title={previewTitle}
                message={previewMessage}
                imageUrl={previewImage}
                imageFile={previewImageFile}
              />
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(detailId)} onOpenChange={(open) => !open && setDetailId(null)}>
        <DialogContent className="left-auto right-0 top-[3vh] h-[94vh] max-h-[94vh] w-[min(760px,96vw)] max-w-none translate-x-0 translate-y-0 overflow-y-auto rounded-l-md border-gray-300 bg-white text-black shadow-none">
          <DialogHeader>
            <DialogTitle className="text-black">Campaign details</DialogTitle>
            <DialogDescription className="text-gray-600">
              Full FCM payload and send outcome.
            </DialogDescription>
          </DialogHeader>
          {detailLoading ? (
            <div className="space-y-3 py-6">
              <div className="h-8 animate-pulse rounded bg-gray-100" />
              <div className="h-36 animate-pulse rounded bg-gray-100" />
            </div>
          ) : detailError ? (
            <ErrorMessage>
              {detailError instanceof Error ? detailError.message : "Could not load campaign."}
            </ErrorMessage>
          ) : detail ? (
            <CampaignDetailPanel campaign={detail.campaign} />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(pendingConfirmation)}
        onOpenChange={(open) => !open && !busy && setPendingConfirmation(null)}
      >
        <DialogContent className="rounded-md border-gray-300 bg-white text-black shadow-none sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-black">
              {pendingConfirmation?.kind === "delete"
                ? "Delete campaign?"
                : isProductionProject
                  ? "Confirm production send"
                  : "Confirm campaign action"}
            </DialogTitle>
            <DialogDescription className="text-gray-600">
              {pendingConfirmation?.kind === "delete"
                ? "This permanently removes the campaign and its saved delivery results."
                : pendingConfirmation?.kind === "send-again"
                  ? `Send the entire campaign group again on ${projectId}? This includes all language copies. Selected target: ${targetLabel(pendingConfirmation.campaign)}.`
                  : `${pendingConfirmation?.action === "schedule" ? "Schedule for " + scheduleDate + " " + scheduleTime + " IST" : "Send now"} to ${audienceDescription} on Firebase project ${projectId}?`}
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => setPendingConfirmation(null)}
              className="border-gray-300 bg-white text-black hover:bg-gray-50"
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={busy}
              onClick={() => void confirmPendingAction()}
              className={
                pendingConfirmation?.kind === "delete"
                  ? "border border-red-300 bg-white text-red-700 hover:bg-red-50"
                  : "bg-blue-600 text-white hover:bg-blue-700"
              }
            >
              {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
              {pendingConfirmation?.kind === "delete" ? "Delete campaign" : "Confirm"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ComposerStepper({
  step,
  onStepChange,
}: {
  step: number;
  onStepChange: (step: number) => void;
}) {
  const labels = ["Notification", "Target", "Scheduling", "Additional options", "Review"];
  return (
    <ol className="grid grid-cols-2 gap-2 sm:grid-cols-5">
      {labels.map((label, index) => (
        <li key={label}>
          <button
            type="button"
            onClick={() => index <= step && onStepChange(index)}
            disabled={index > step}
            className={`flex w-full items-center gap-2 rounded-md border px-2.5 py-2 text-left text-[11px] ${
              index === step
                ? "border-blue-600 bg-blue-50 text-blue-700"
                : index < step
                  ? "border-gray-300 bg-gray-100 text-gray-600"
                  : "border-gray-200 bg-white text-gray-600"
            }`}
          >
            <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full border border-current">
              {index < step ? <Check className="h-3 w-3" /> : index + 1}
            </span>
            <span className="truncate">{label}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

function NotificationStep({
  title,
  message,
  notificationName,
  imageUrl,
  imageFile,
  copiesInOtherLanguages,
  copies,
  copyTab,
  copyImageFiles,
  testToken,
  busy,
  testBusy,
  imageInputRef,
  copyImageInputRef,
  onTitleChange,
  onMessageChange,
  onNameChange,
  onImageUrlChange,
  onImageFileChange,
  onCopiesToggle,
  onCopyTabChange,
  onCopyChange,
  onTestTokenChange,
  onSendTest,
}: {
  title: string;
  message: string;
  notificationName: string;
  imageUrl: string;
  imageFile: File | null;
  copiesInOtherLanguages: boolean;
  copies: CampaignCopy;
  copyTab: Exclude<CampaignLanguage, "all">;
  copyImageFiles: Partial<Record<CopyLanguage, File | null>>;
  testToken: string;
  busy: boolean;
  testBusy: boolean;
  imageInputRef: RefObject<HTMLInputElement | null>;
  copyImageInputRef: RefObject<HTMLInputElement | null>;
  onTitleChange: (value: string) => void;
  onMessageChange: (value: string) => void;
  onNameChange: (value: string) => void;
  onImageUrlChange: (value: string) => void;
  onImageFileChange: (
    event: ChangeEvent<HTMLInputElement>,
    language?: Exclude<CampaignLanguage, "all">,
  ) => void;
  onCopiesToggle: (enabled: boolean) => void;
  onCopyTabChange: (language: Exclude<CampaignLanguage, "all">) => void;
  onCopyChange: (
    language: Exclude<CampaignLanguage, "all">,
    field: "title" | "message" | "imageUrl",
    value: string,
  ) => void;
  onTestTokenChange: (value: string) => void;
  onSendTest: (code?: string) => Promise<boolean | undefined>;
}) {
  const copy = copies[copyTab];
  const [includeCode, setIncludeCode] = useState(false);
  const [expectedCode, setExpectedCode] = useState("");
  const [enteredCode, setEnteredCode] = useState("");
  const sendTest = async () => {
    setExpectedCode("");
    setEnteredCode("");
    const code = includeCode
      ? String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000))
      : undefined;
    if ((await onSendTest(code)) && code) setExpectedCode(code);
  };
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold text-black">Notification</h3>
        <p className="mt-1 text-xs text-gray-600">
          Add the message content and optional image for Android devices.
        </p>
      </div>
      <label className="flex items-center gap-2 text-sm text-black">
        <input
          type="checkbox"
          checked={copiesInOtherLanguages}
          disabled={busy}
          onChange={(event) => onCopiesToggle(event.target.checked)}
          className="h-4 w-4 accent-blue-600"
        />
        Create copies in other languages (English, Hindi and Tamil required, other languages
        optional)
      </label>
      {copiesInOtherLanguages ? (
        <>
          <div className="flex flex-wrap gap-2 border-b border-gray-200">
            {LANGUAGE_OPTIONS.map(({ code, label }) => (
              <button
                type="button"
                key={code}
                onClick={() => onCopyTabChange(code)}
                className={`border-b-2 px-3 py-2 text-sm ${
                  copyTab === code
                    ? "border-blue-600 text-blue-700"
                    : "border-transparent text-gray-600 hover:text-black"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <CampaignTextFields
            language={copyTab}
            title={copy.title}
            message={copy.message}
            imageUrl={copy.imageUrl || ""}
            imageFile={copyImageFiles[copyTab] ?? null}
            imageInputRef={copyImageInputRef}
            disabled={busy}
            onTitleChange={(value) => onCopyChange(copyTab, "title", value)}
            onMessageChange={(value) => onCopyChange(copyTab, "message", value)}
            onImageUrlChange={(value) => onCopyChange(copyTab, "imageUrl", value)}
            onImageFileChange={(event) => onImageFileChange(event, copyTab)}
          />
        </>
      ) : (
        <>
          <CampaignTextFields
            title={title}
            message={message}
            imageUrl={imageUrl}
            imageFile={imageFile}
            imageInputRef={imageInputRef}
            disabled={busy}
            onTitleChange={onTitleChange}
            onMessageChange={onMessageChange}
            onImageUrlChange={onImageUrlChange}
            onImageFileChange={(event) => onImageFileChange(event)}
          />
          <div>
            <label htmlFor="campaign-name" className="mb-1.5 block text-xs text-gray-600">
              Notification name <span className="text-gray-600">(optional)</span>
            </label>
            <Input
              id="campaign-name"
              value={notificationName}
              maxLength={100}
              disabled={busy}
              onChange={(event) => onNameChange(event.target.value)}
              placeholder="Internal name for reports"
              className={LIGHT_INPUT}
            />
          </div>
        </>
      )}
      {copiesInOtherLanguages && (
        <div>
          <label htmlFor="campaign-name-multi" className="mb-1.5 block text-xs text-gray-600">
            Notification name <span className="text-gray-600">(optional)</span>
          </label>
          <Input
            id="campaign-name-multi"
            value={notificationName}
            maxLength={100}
            disabled={busy}
            onChange={(event) => onNameChange(event.target.value)}
            placeholder="Internal name shared by the language copies"
            className={LIGHT_INPUT}
          />
        </div>
      )}
      <div className="rounded-lg border border-gray-200 bg-white p-3">
        <p className="mb-2 text-xs font-medium text-gray-600">Send test message</p>
        <div className="flex flex-wrap gap-2">
          <Input
            value={testToken}
            disabled={testBusy}
            onChange={(event) => {
              setExpectedCode("");
              onTestTokenChange(event.target.value);
            }}
            placeholder="Paste a single FCM registration token"
            className={`min-w-[220px] flex-1 ${LIGHT_INPUT}`}
          />
          <Button
            type="button"
            variant="outline"
            disabled={testBusy || busy}
            onClick={sendTest}
            className="border-gray-300 bg-white text-black hover:bg-gray-50"
          >
            {testBusy ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
            Send test message
          </Button>
        </div>
        <label className="mt-3 flex items-center gap-2 text-sm text-gray-700">
          <input
            type="checkbox"
            checked={includeCode}
            disabled={testBusy}
            onChange={(event) => {
              setExpectedCode("");
              setIncludeCode(event.target.checked);
            }}
          />
          Add a six-digit code to this test only to check receipt on the phone
        </label>
        {expectedCode && (
          <div className="mt-3 space-y-2 text-sm text-gray-700" role="status">
            {enteredCode === expectedCode ? (
              <p className="text-green-800">Code matched for the last test message.</p>
            ) : (
              <>
                <label className="block">
                  Enter the code from the latest notification on the test phone
                  <Input
                    className={`mt-1 max-w-40 ${LIGHT_INPUT}`}
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={6}
                    value={enteredCode}
                    onChange={(event) => setEnteredCode(event.target.value.replace(/\D/g, ""))}
                  />
                </label>
                {enteredCode.length === 6 && (
                  <p className="text-red-700">Code mismatch. Check the latest notification.</p>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function CampaignTextFields({
  language,
  title,
  message,
  imageUrl,
  imageFile,
  imageInputRef,
  disabled,
  onTitleChange,
  onMessageChange,
  onImageUrlChange,
  onImageFileChange,
}: {
  language?: string;
  title: string;
  message: string;
  imageUrl: string;
  imageFile: File | null;
  imageInputRef: RefObject<HTMLInputElement | null>;
  disabled: boolean;
  onTitleChange: (value: string) => void;
  onMessageChange: (value: string) => void;
  onImageUrlChange: (value: string) => void;
  onImageFileChange: (event: ChangeEvent<HTMLInputElement>) => void;
}) {
  const suffix = language ? `-${language}` : "";
  return (
    <>
      <div>
        <label htmlFor={`campaign-title${suffix}`} className="mb-1.5 block text-xs text-gray-600">
          Title
        </label>
        <Input
          id={`campaign-title${suffix}`}
          value={title}
          maxLength={120}
          disabled={disabled}
          onChange={(event) => onTitleChange(event.target.value)}
          placeholder="Notification title"
          className={LIGHT_INPUT}
        />
        <p className="mt-1 text-right text-[10px] text-gray-600">{title.length}/120</p>
      </div>
      <div>
        <label htmlFor={`campaign-body${suffix}`} className="mb-1.5 block text-xs text-gray-600">
          Text
        </label>
        <Textarea
          id={`campaign-body${suffix}`}
          value={message}
          maxLength={3000}
          rows={4}
          disabled={disabled}
          onChange={(event) => onMessageChange(event.target.value)}
          placeholder="Write the notification text"
          className={`resize-y ${LIGHT_INPUT}`}
        />
        <p className="mt-1 text-right text-[10px] text-gray-600">{message.length}/3000</p>
      </div>
      <div>
        <label
          htmlFor={`campaign-image-url${suffix}`}
          className="mb-1.5 block text-xs text-gray-600"
        >
          Image <span className="text-gray-600">(optional)</span>
        </label>
        <Input
          id={`campaign-image-url${suffix}`}
          value={imageUrl}
          disabled={disabled}
          onChange={(event) => onImageUrlChange(event.target.value)}
          placeholder="https://… or upload an image"
          className={LIGHT_INPUT}
        />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input
            ref={imageInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            disabled={disabled}
            onChange={onImageFileChange}
            className="max-w-full rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm text-gray-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 file:mr-3 file:rounded-md file:border-0 file:bg-gray-100 file:px-3 file:py-1.5 file:text-sm file:text-black"
          />
          <ImagePlus className="h-4 w-4 text-gray-600" />
          {imageFile && <span className="text-xs text-gray-600">{imageFile.name}</span>}
        </div>
        <p className="mt-1 text-[10px] text-gray-600">
          HTTPS URL or JPEG, PNG, WebP upload up to 5 MB.
        </p>
      </div>
    </>
  );
}

function TargetStep({
  targetType,
  language,
  topic,
  copiesInOtherLanguages,
  onTargetTypeChange,
  onLanguageChange,
  onTopicChange,
}: {
  targetType: CampaignTargetType;
  language: CampaignLanguage;
  topic: string;
  copiesInOtherLanguages: boolean;
  onTargetTypeChange: (target: CampaignTargetType) => void;
  onLanguageChange: (language: CampaignLanguage) => void;
  onTopicChange: (topic: string) => void;
}) {
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold text-black">Target</h3>
        <p className="mt-1 text-xs text-gray-600">Choose an iHerd app segment or an FCM topic.</p>
      </div>
      <div className="flex gap-2 rounded-lg bg-white p-1">
        {(["segment", "topic"] as const).map((target) => (
          <button
            type="button"
            key={target}
            disabled={target === "topic" && copiesInOtherLanguages}
            onClick={() => onTargetTypeChange(target)}
            className={`flex-1 rounded-md px-3 py-2 text-sm font-medium ${
              targetType === target ? "bg-blue-50 text-blue-700" : "text-gray-600 hover:text-black"
            }`}
          >
            {target === "segment" ? "User segment" : "Topic"}
          </button>
        ))}
      </div>
      {copiesInOtherLanguages && (
        <p className="text-xs text-gray-600">
          Language copies require a user segment so each copy goes to a separate topic.
        </p>
      )}
      {targetType === "segment" ? (
        <div className="rounded-lg border border-gray-200 bg-white p-4">
          <div className="flex items-center gap-3">
            <Smartphone className="h-5 w-5 text-blue-600" />
            <div>
              <p className="text-sm font-medium text-black">
                All users with a matching topic subscription
              </p>
              <p className="text-xs text-gray-600">
                Reaches subscribed devices across roles. Account registration alone does not
                subscribe a device.
              </p>
            </div>
          </div>
        </div>
      ) : (
        <div>
          <label htmlFor="campaign-topic" className="mb-1.5 block text-xs text-gray-600">
            Topic name
          </label>
          <Input
            id="campaign-topic"
            value={topic}
            onChange={(event) => onTopicChange(event.target.value)}
            maxLength={900}
            placeholder="Enter an FCM topic"
            className={LIGHT_INPUT}
          />
          <p className="mt-1 text-[10px] text-gray-600">
            Use an existing iHerd topic. Language metadata does not filter a custom topic.
          </p>
        </div>
      )}
      <div>
        <label htmlFor="campaign-language" className="mb-1.5 block text-xs text-gray-600">
          Language
        </label>
        {copiesInOtherLanguages ? (
          <div className="rounded-lg border border-gray-200 bg-white px-3 py-2.5 text-sm text-gray-600">
            {targetType === "topic"
              ? "Each included copy goes to the same custom topic."
              : "Each included copy goes to its matching language topic."}
          </div>
        ) : (
          <select
            id="campaign-language"
            value={language}
            onChange={(event) => onLanguageChange(event.target.value as CampaignLanguage)}
            className="h-10 w-full rounded-md border border-gray-300 bg-white px-3 text-sm text-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            <option value="all">
              {targetType === "segment" ? "All languages · all_users" : "All languages"}
            </option>
            {LANGUAGE_OPTIONS.map(({ code, label }) => (
              <option key={code} value={code}>
                {label}
                {targetType === "segment" ? ` · all_users_${code}` : ""}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

function SchedulingStep({
  deliveryChoice,
  date,
  time,
  onDeliveryChoiceChange,
  onDateChange,
  onTimeChange,
}: {
  deliveryChoice: DeliveryChoice;
  date: string;
  time: string;
  onDeliveryChoiceChange: (choice: DeliveryChoice) => void;
  onDateChange: (date: string) => void;
  onTimeChange: (time: string) => void;
}) {
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold text-black">Scheduling</h3>
        <p className="mt-1 text-xs text-gray-600">Choose when the campaign should be sent.</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {(["now", "scheduled"] as const).map((choice) => (
          <button
            type="button"
            key={choice}
            onClick={() => onDeliveryChoiceChange(choice)}
            className={`rounded-lg border p-4 text-left ${
              deliveryChoice === choice
                ? "border-blue-600 bg-blue-50"
                : "border-gray-200 bg-white hover:border-gray-400"
            }`}
          >
            <div className="flex items-center gap-2 text-sm font-medium text-black">
              {choice === "now" ? (
                <Send className="h-4 w-4" />
              ) : (
                <CalendarDays className="h-4 w-4" />
              )}
              {choice === "now" ? "Now" : "Scheduled"}
            </div>
            <p className="mt-1 text-xs text-gray-600">
              {choice === "now" ? "Send as soon as you publish." : "Choose a future date and time."}
            </p>
          </button>
        ))}
      </div>
      {deliveryChoice === "scheduled" && (
        <div className="space-y-3 rounded-lg border border-gray-200 bg-white p-4">
          <p className="text-sm font-medium text-black">Send to eligible users</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="campaign-date" className="mb-1.5 block text-xs text-gray-600">
                Date
              </label>
              <Input
                id="campaign-date"
                type="date"
                min={indiaToday()}
                value={date}
                onChange={(event) => onDateChange(event.target.value)}
                className={LIGHT_INPUT}
              />
            </div>
            <div>
              <label htmlFor="campaign-time" className="mb-1.5 block text-xs text-gray-600">
                Time
              </label>
              <Input
                id="campaign-time"
                type="time"
                min={date === indiaToday() ? indiaTimeNow() : undefined}
                value={time}
                onChange={(event) => onTimeChange(event.target.value)}
                className={LIGHT_INPUT}
              />
            </div>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-gray-300 bg-white px-3 py-1.5 text-xs text-gray-600">
            <Clock3 className="h-3.5 w-3.5" />
            (GMT+05:30) India Time
          </span>
          <p className="text-[11px] text-gray-600">
            Times in the past are rejected before scheduling.
          </p>
        </div>
      )}
    </div>
  );
}

function AdditionalOptionsStep({
  channelId,
  soundEnabled,
  data,
  onChannelChange,
  onSoundChange,
  onDataChange,
}: {
  channelId: string;
  soundEnabled: boolean;
  data: CustomDataRow[];
  onChannelChange: (value: string) => void;
  onSoundChange: (enabled: boolean) => void;
  onDataChange: (data: CustomDataRow[]) => void;
}) {
  const updateDataRow = (index: number, field: keyof CustomDataRow, value: string) => {
    onDataChange(
      data.map((row, rowIndex) => (rowIndex === index ? { ...row, [field]: value } : row)),
    );
  };
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold text-black">Additional options</h3>
        <p className="mt-1 text-xs text-gray-600">Optional Android settings and custom FCM data.</p>
      </div>
      <div>
        <label htmlFor="campaign-channel" className="mb-1.5 block text-xs text-gray-600">
          Android notification channel
        </label>
        <Input
          id="campaign-channel"
          value={channelId}
          maxLength={100}
          onChange={(event) => onChannelChange(event.target.value)}
          className={LIGHT_INPUT}
        />
      </div>
      <div>
        <p className="mb-2 text-xs text-gray-600">Sound</p>
        <div className="inline-flex rounded-md border border-gray-300 p-1">
          {([true, false] as const).map((enabled) => (
            <button
              type="button"
              key={String(enabled)}
              onClick={() => onSoundChange(enabled)}
              className={`rounded px-3 py-1.5 text-xs ${
                soundEnabled === enabled ? "bg-blue-50 text-blue-700" : "text-gray-600"
              }`}
            >
              {enabled ? "Enabled" : "Disabled"}
            </button>
          ))}
        </div>
      </div>
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-xs font-medium text-gray-600">Custom data</p>
            <p className="text-[10px] text-gray-600">
              Use destination or image_url; the key "route" is reserved.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onDataChange([...data, { key: "", value: "" }])}
            disabled={data.length >= 20}
            className="border-gray-300 bg-white text-black hover:bg-gray-50"
          >
            <Plus className="h-3.5 w-3.5" /> Add row
          </Button>
        </div>
        {data.length === 0 ? (
          <p className="rounded-md border border-dashed border-gray-300 p-4 text-xs text-gray-600">
            No custom data rows added.
          </p>
        ) : (
          <div className="space-y-2">
            {data.map((row, index) => (
              <div key={index} className="grid grid-cols-[1fr_1.5fr_auto] gap-2">
                <Input
                  value={row.key}
                  onChange={(event) => updateDataRow(index, "key", event.target.value)}
                  placeholder="Key (e.g. destination)"
                  className={LIGHT_INPUT}
                />
                <Input
                  value={row.value}
                  onChange={(event) => updateDataRow(index, "value", event.target.value)}
                  placeholder="Value"
                  className={LIGHT_INPUT}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove data row ${index + 1}`}
                  onClick={() => onDataChange(data.filter((_, rowIndex) => rowIndex !== index))}
                  className="text-gray-600 hover:bg-gray-50 hover:text-red-700"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function ReviewStep({
  title,
  message,
  targetLabel,
  languageLabel,
  scheduleLabel,
  channelId,
  soundEnabled,
}: {
  title: string;
  message: string;
  targetLabel: string;
  languageLabel: string;
  scheduleLabel: string;
  channelId: string;
  soundEnabled: boolean;
}) {
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold text-black">Review</h3>
        <p className="mt-1 text-xs text-gray-600">Review delivery settings before publishing.</p>
      </div>
      <div className="space-y-3 rounded-lg border border-gray-200 bg-white p-4">
        <div>
          <p className="text-xs text-gray-600">Notification</p>
          <p className="mt-1 whitespace-pre-wrap break-words text-sm font-semibold text-black">
            {title || "—"}
          </p>
          <p className="mt-1 whitespace-pre-wrap break-words text-xs text-gray-600">
            {message || "—"}
          </p>
        </div>
        {[
          ["Target", targetLabel],
          ["Language", languageLabel],
          ["Schedule", scheduleLabel],
          ["Channel", channelId || "iherd_updates"],
          ["Sound", soundEnabled ? "Enabled" : "Disabled"],
        ].map(([label, value]) => (
          <div
            key={label}
            className="flex justify-between gap-4 border-t border-gray-200 pt-2 text-xs"
          >
            <span className="text-gray-600">{label}</span>
            <span className="text-right text-black">{value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function AndroidPreview({
  title,
  message,
  imageUrl,
  imageFile,
}: {
  title: string;
  message: string;
  imageUrl?: string | null;
  imageFile?: File | null;
}) {
  const [fileUrl, setFileUrl] = useState("");
  useEffect(() => {
    if (!imageFile) {
      setFileUrl("");
      return;
    }
    const url = URL.createObjectURL(imageFile);
    setFileUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [imageFile]);
  const previewUrl = fileUrl || imageUrl;
  return (
    <div className="sticky top-6">
      <div className="mb-3">
        <h3 className="text-sm font-semibold text-black">Preview</h3>
        <p className="mt-1 text-xs text-gray-600">Live Android notification preview</p>
      </div>
      <div className="rounded-md border border-gray-200 bg-white p-3">
        <div className="rounded-md border border-gray-200 bg-gray-100 p-3">
          <div className="mb-2 flex items-center gap-2 text-[10px] text-gray-600">
            <span className="grid h-5 w-5 place-items-center rounded bg-blue-600 text-[9px] font-bold text-white">
              iH
            </span>
            iHerd · now
          </div>
          {previewUrl && (
            <img src={previewUrl} alt="" className="mb-2 max-h-32 w-full rounded-md object-cover" />
          )}
          <p className="whitespace-pre-wrap break-words text-sm font-semibold text-black">
            {title || "Notification title"}
          </p>
          <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-gray-600">
            {message || "Your notification text will appear here."}
          </p>
        </div>
      </div>
    </div>
  );
}

function CampaignFiltersDialog({
  open,
  onOpenChange,
  targetFilter,
  fromFilter,
  toFilter,
  onApply,
  onClear,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetFilter: string;
  fromFilter: string;
  toFilter: string;
  onApply: (target: string, from: string, to: string) => void;
  onClear: () => void;
}) {
  const [target, setTarget] = useState(targetFilter);
  const [from, setFrom] = useState(fromFilter);
  const [to, setTo] = useState(toFilter);
  return (
    <Dialog
      open={open}
      onOpenChange={(isOpen) => {
        if (isOpen) {
          setTarget(targetFilter);
          setFrom(fromFilter);
          setTo(toFilter);
        }
        onOpenChange(isOpen);
      }}
    >
      <DialogContent className="rounded-md border-gray-300 bg-white text-black shadow-none sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-black">Filter campaigns</DialogTitle>
          <DialogDescription className="text-gray-600">
            Narrow the campaign list by target and schedule dates.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <label htmlFor="filter-target" className="mb-1.5 block text-xs text-gray-600">
              Target
            </label>
            <select
              id="filter-target"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              className="h-10 w-full rounded-md border border-gray-300 bg-white px-3 text-sm text-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            >
              <option value="">All targets</option>
              <option value="segment">User segment</option>
              <option value="topic">Topic</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="filter-from" className="mb-1.5 block text-xs text-gray-600">
                From
              </label>
              <Input
                id="filter-from"
                type="date"
                value={from}
                onChange={(event) => setFrom(event.target.value)}
                className={LIGHT_INPUT}
              />
            </div>
            <div>
              <label htmlFor="filter-to" className="mb-1.5 block text-xs text-gray-600">
                To
              </label>
              <Input
                id="filter-to"
                type="date"
                value={to}
                onChange={(event) => setTo(event.target.value)}
                className={LIGHT_INPUT}
              />
            </div>
          </div>
        </div>
        <div className="flex justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setTarget("");
              setFrom("");
              setTo("");
              onClear();
            }}
            className="text-gray-600 hover:bg-gray-50 hover:text-black"
          >
            Clear filters
          </Button>
          <Button
            type="button"
            onClick={() => onApply(target, from, to)}
            className="bg-blue-600 text-white hover:bg-blue-700"
          >
            Apply filters
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function CampaignDetailPanel({ campaign }: { campaign: MessagingCampaign }) {
  const status = getCampaignStatus(campaign.status);
  const payload = campaign.rawFcmJson || {
    destination: campaign.targetTopic,
    notification: {
      title: campaign.title,
      body: campaign.message,
      imageUrl: campaign.imageUrl || undefined,
    },
    android: {
      notification: {
        channelId: campaign.channelId || "iherd_updates",
        sound: campaign.soundEnabled === false ? undefined : "default",
      },
    },
    data: campaign.customData || {},
  };
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="whitespace-pre-wrap break-words text-lg font-semibold text-black">
            {campaign.title}
          </h3>
          <p className="mt-1 whitespace-pre-wrap break-words text-sm text-gray-600">
            {campaign.message}
          </p>
          {campaign.notificationName && (
            <p className="mt-2 text-xs text-gray-600">Internal name: {campaign.notificationName}</p>
          )}
        </div>
        <span className={`rounded-full border px-2.5 py-1 text-xs ${statusStyle(status)}`}>
          {status}
        </span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <DetailValue label="Target" value={targetLabel(campaign)} />
        <DetailValue label="FCM topic" value={campaign.targetTopic} />
        <DetailValue
          label="App destination"
          value={campaign.customData?.destination || "Not set"}
        />
        <DetailValue label="Language" value={campaign.language.toUpperCase()} />
        <DetailValue label="Group ID" value={campaign.groupId} />
        <DetailValue label="Start (IST)" value={formatCampaignDate(campaignStart(campaign))} />
        <DetailValue label="End (IST)" value={formatCampaignDate(campaignEnd(campaign))} />
        <DetailValue label="Analytics label" value={campaign.analyticsLabel || "—"} />
        <DetailValue label="Last updated" value={formatCampaignDate(campaign.updatedAt)} />
        <DetailValue
          label="Estimated audience"
          value={
            campaign.estimatedAudience == null
              ? "Unknown"
              : formatCount(campaign.estimatedAudience, true)
          }
        />
        <DetailValue
          label="Multicast sends accepted"
          value={campaign.sendsCount?.toLocaleString() || "—"}
        />
        <DetailValue label="Failures" value={String(campaign.failureCount || 0)} />
        <DetailValue label="Impressions" value="—" />
        <DetailValue label="FCM message ID" value={campaign.fcmMessageId || "—"} />
      </div>
      {campaign.imageUrl && (
        <div className="space-y-2">
          <p className="text-xs font-semibold text-gray-600">Image</p>
          <a
            href={campaign.imageUrl}
            target="_blank"
            rel="noreferrer"
            className="text-xs text-blue-700 underline"
          >
            {campaign.imageUrl}
          </a>
          <img
            src={campaign.imageUrl}
            alt="Campaign image"
            className="max-h-56 rounded-lg border border-gray-200 object-contain"
          />
        </div>
      )}
      {campaign.lastError && <ErrorMessage>{campaign.lastError}</ErrorMessage>}
      <div className="space-y-2">
        <h4 className="text-sm font-semibold text-black">Payload</h4>
        <p className="text-xs text-gray-600">
          Completed means FCM accepted the request. Topic recipient counts and device delivery are
          unavailable here. Use the analytics label in Firebase Reports when enabled.
        </p>
        <pre className="max-h-[420px] overflow-auto rounded-lg border border-gray-200 bg-gray-100 p-3 text-[11px] leading-5 text-gray-600">
          {JSON.stringify(payload, null, 2)}
        </pre>
      </div>
    </div>
  );
}

function DetailValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-gray-200 bg-white p-3">
      <p className="text-[10px] uppercase tracking-wide text-gray-600">{label}</p>
      <p className="mt-1 break-all text-xs text-black">{value}</p>
    </div>
  );
}

function CampaignReports({
  report,
  isLoading,
  onOpenCampaigns,
}: {
  report?: Awaited<ReturnType<typeof getCampaignReport>>;
  isLoading: boolean;
  onOpenCampaigns: () => void;
}) {
  const registrations = report?.registrations;
  const cards = [
    ["Campaigns", report?.total ?? 0],
    ["Completed", report?.completed ?? 0],
    ["Scheduled", report?.scheduled ?? 0],
    ["Failed", report?.failed ?? 0],
    ["Unconfirmed", report?.unconfirmed ?? 0],
    ["Topic requests accepted", report?.acceptedTopics ?? 0],
    ["Device tokens accepted", report?.sendsCount ?? 0],
  ] as const;
  return (
    <section className="space-y-5">
      <div className="rounded-md border border-gray-200 bg-white p-5">
        <h2 className="font-semibold">Active registered devices</h2>
        <p className="mt-2 text-2xl font-semibold">
          {isLoading ? <CardLoader /> : (registrations?.active.toLocaleString() ?? "Unknown")}
        </p>
        {registrations && (
          <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="font-medium">By role</dt>
              {(["farmer", "seller", "veterinarian"] as const).map((role) => (
                <dd key={role} className="mt-1 flex justify-between capitalize">
                  <span>{role}</span>
                  <span>{registrations.byRole[role]}</span>
                </dd>
              ))}
            </div>
            <div>
              <dt className="font-medium">By preferred language</dt>
              {[...LANGUAGE_OPTIONS, { code: "und" as const, label: "Unknown" }].map(
                ({ code, label }) => (
                  <dd key={code} className="mt-1 flex justify-between">
                    <span>{label}</span>
                    <span>{registrations.byLanguage[code]}</span>
                  </dd>
                ),
              )}
            </div>
          </dl>
        )}
        <p className="mt-4 text-sm text-gray-600">
          Topic audience unknown. Counts reflect unique active FCM tokens. A registration does not
          establish a current subscription, permission or delivery.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {cards.map(([label, value]) => (
          <div key={label} className="rounded-md border border-gray-200 bg-white p-5">
            <p className="text-xs text-gray-600">{label}</p>
            <p className="mt-2 text-2xl font-semibold text-black">
              {isLoading ? <CardLoader /> : Number(value).toLocaleString()}
            </p>
          </div>
        ))}
      </div>
      <div className="rounded-md border border-gray-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-black">Delivery reporting</h2>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-gray-600">
          Completed means FCM accepted the request. Phone receipt and impressions are unknown.
          Unconfirmed means acceptance could not be established. Check the receipt before resending.
        </p>
        <Button
          type="button"
          variant="outline"
          onClick={onOpenCampaigns}
          className="mt-4 border-gray-300 bg-white text-black hover:bg-gray-50"
        >
          View campaigns
        </Button>
      </div>
    </section>
  );
}
