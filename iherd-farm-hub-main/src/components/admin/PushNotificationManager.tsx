import { useMemo, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  CalendarClock,
  Eye,
  ImagePlus,
  LoaderCircle,
  Languages,
  RefreshCw,
  Send,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { usePushNotificationHistory } from "@/hooks/usePushNotificationHistory";
import {
  cancelPushNotification,
  createPushNotification,
  getPushNotification,
  NotificationLanguage,
  NotificationRole,
  NotificationStatus,
  NotificationTranslation,
  PushNotificationDetails,
  PushNotificationRecord,
  schedulePushNotification,
  sendPushNotification,
  translatePushNotification,
  uploadPushNotificationImage,
} from "@/lib/pushNotificationApi";

type TranslationSet = Record<NotificationLanguage, NotificationTranslation>;
type TranslationEdits = Record<NotificationLanguage, boolean>;

const EMPTY_TRANSLATIONS: TranslationSet = {
  en: { title: "", message: "" },
  ta: { title: "", message: "" },
  hi: { title: "", message: "" },
};

const ROLE_OPTIONS: Array<{ value: NotificationRole; label: string }> = [
  { value: "farmer", label: "Farmer" },
  { value: "veterinarian", label: "Veterinarian" },
  { value: "seller", label: "Seller" },
];

const HISTORY_FILTERS: Array<"All" | NotificationStatus> = [
  "All",
  "Scheduled",
  "Sent",
  "Partially Failed",
  "unconfirmed",
  "Failed",
  "Cancelled",
];

const TIME_ZONES = [
  "UTC",
  "Asia/Kolkata",
  "Asia/Dubai",
  "Asia/Dhaka",
  "Asia/Kathmandu",
  "Asia/Singapore",
  "Asia/Jakarta",
  "Asia/Kuala_Lumpur",
  "Europe/London",
  "America/New_York",
];

function localDateValue(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function zonedDateTimeToIso(date: string, time: string, timeZone: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match || !timeMatch) throw new Error("Choose a valid schedule date and time.");

  const desired = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(timeMatch[1]),
    minute: Number(timeMatch[2]),
  };
  const desiredUtc = Date.UTC(
    desired.year,
    desired.month - 1,
    desired.day,
    desired.hour,
    desired.minute,
  );
  let candidate = desiredUtc;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(candidate))
      .reduce<Record<string, number>>((result, part) => {
        if (part.type !== "literal") result[part.type] = Number(part.value);
        return result;
      }, {});
    const representedUtc = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
    );
    const difference = desiredUtc - representedUtc;
    if (difference === 0) break;
    candidate += difference;
  }

  const finalParts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .formatToParts(new Date(candidate))
    .reduce<Record<string, number>>((result, part) => {
      if (part.type !== "literal") result[part.type] = Number(part.value);
      return result;
    }, {});
  if (
    finalParts.year !== desired.year ||
    finalParts.month !== desired.month ||
    finalParts.day !== desired.day ||
    finalParts.hour !== desired.hour ||
    finalParts.minute !== desired.minute
  ) {
    throw new Error("That local time does not exist in the selected time zone.");
  }
  const result = new Date(candidate);
  if (result.getTime() <= Date.now()) {
    throw new Error("Choose a future date and time.");
  }
  return result.toISOString();
}

function formatDate(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

function audienceLabel(record: PushNotificationRecord): string {
  if (record.audience?.all) return "All users";
  const labels = (record.audience?.roles || []).map(
    (role) => ROLE_OPTIONS.find((option) => option.value === role)?.label || role,
  );
  return labels.length ? labels.join(", ") : "—";
}

function statusClass(status: NotificationStatus): string {
  switch (status) {
    case "Sent":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700";
    case "Scheduled":
      return "border-blue-500/30 bg-blue-500/10 text-blue-700";
    case "unconfirmed":
    case "Processing":
      return "border-amber-500/30 bg-amber-500/10 text-amber-700";
    case "Partially Failed":
      return "border-orange-500/30 bg-orange-500/10 text-orange-700";
    case "Cancelled":
      return "border-muted-foreground/30 bg-muted text-muted-foreground";
    default:
      return "border-destructive/30 bg-destructive/10 text-destructive";
  }
}

function LanguageEditor({
  code,
  label,
  value,
  onChange,
}: {
  code: NotificationLanguage;
  label: string;
  value: NotificationTranslation;
  onChange: (field: keyof NotificationTranslation, text: string) => void;
}) {
  return (
    <div className="space-y-3 rounded-2xl border bg-background p-4">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">{label}</h4>
        <Badge variant="outline" className="text-[10px] uppercase">
          {code}
        </Badge>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`notification-title-${code}`} className="text-xs">
          Title
        </Label>
        <Input
          id={`notification-title-${code}`}
          value={value.title}
          maxLength={120}
          onChange={(event) => onChange("title", event.target.value)}
          placeholder={`${label} title`}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`notification-message-${code}`} className="text-xs">
          Message
        </Label>
        <Textarea
          id={`notification-message-${code}`}
          value={value.message}
          maxLength={3000}
          onChange={(event) => onChange("message", event.target.value)}
          placeholder={`${label} message`}
          rows={3}
          className="resize-y"
        />
      </div>
    </div>
  );
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The notification request failed.";
}

export function PushNotificationManager() {
  const queryClient = useQueryClient();
  const { data: history = [], isLoading, isError, error, refetch } = usePushNotificationHistory();
  const [translations, setTranslations] = useState<TranslationSet>(EMPTY_TRANSLATIONS);
  const editedRef = useRef<TranslationEdits>({ en: false, ta: false, hi: false });
  const [allUsers, setAllUsers] = useState(false);
  const [roles, setRoles] = useState<NotificationRole[]>([]);
  const [deliveryType, setDeliveryType] = useState<"immediate" | "scheduled">("immediate");
  const [scheduleDate, setScheduleDate] = useState("");
  const [scheduleTime, setScheduleTime] = useState("");
  const [timeZone, setTimeZone] = useState(
    Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  );
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [filter, setFilter] = useState<"All" | NotificationStatus>("All");
  const [search, setSearch] = useState("");
  const [detail, setDetail] = useState<PushNotificationDetails | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);

  const visibleHistory = useMemo(
    () =>
      history.filter((record) => {
        const statusMatches = filter === "All" || record.status === filter;
        const searchText =
          `${record.title} ${record.message} ${audienceLabel(record)}`.toLowerCase();
        return statusMatches && searchText.includes(search.trim().toLowerCase());
      }),
    [history, filter, search],
  );

  const updateTranslation = (
    language: NotificationLanguage,
    field: keyof NotificationTranslation,
    value: string,
  ) => {
    editedRef.current = { ...editedRef.current, [language]: true };
    setTranslations((current) => {
      const next = {
        ...current,
        [language]: { ...current[language], [field]: value },
      };
      if (language === "en") {
        if (!editedRef.current.ta) next.ta = EMPTY_TRANSLATIONS.ta;
        if (!editedRef.current.hi) next.hi = EMPTY_TRANSLATIONS.hi;
      }
      return next;
    });
  };

  const toggleRole = (role: NotificationRole, checked: boolean) => {
    setRoles((current) => {
      const next = checked
        ? [...new Set([...current, role])]
        : current.filter((value) => value !== role);
      if (next.length > 0) setAllUsers(false);
      return next;
    });
  };

  const resetForm = () => {
    setTranslations(EMPTY_TRANSLATIONS);
    editedRef.current = { en: false, ta: false, hi: false };
    setAllUsers(false);
    setRoles([]);
    setDeliveryType("immediate");
    setScheduleDate("");
    setScheduleTime("");
    setImageFile(null);
  };

  const handleTranslate = async () => {
    const english = translations.en;
    if (!english.title.trim() || !english.message.trim()) {
      toast.error("Enter the English title and message before translating.");
      return;
    }

    setTranslating(true);
    try {
      const generated = await translatePushNotification(
        english.title.trim(),
        english.message.trim(),
      );
      setTranslations((current) => {
        if (
          current.en.title.trim() !== english.title.trim() ||
          current.en.message.trim() !== english.message.trim()
        ) {
          return current;
        }
        return {
          ...current,
          ...(!editedRef.current.ta && generated.ta ? { ta: generated.ta } : {}),
          ...(!editedRef.current.hi && generated.hi ? { hi: generated.hi } : {}),
        };
      });
      toast.success("Translations generated. Review and edit them before sending.");
    } catch (requestError) {
      toast.error(getErrorMessage(requestError));
    } finally {
      setTranslating(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = translations.en.title.trim();
    const message = translations.en.message.trim();
    if (!title || !message) {
      toast.error("Enter an English title and message.");
      return;
    }
    if (!allUsers && roles.length === 0) {
      toast.error("Choose All users or at least one role.");
      return;
    }

    setBusy(true);
    try {
      if (deliveryType === "scheduled") {
        if (!scheduleDate || !scheduleTime || !timeZone.trim()) {
          throw new Error("Choose the schedule date, time, and time zone.");
        }
      }
      if (
        allUsers &&
        !window.confirm(
          deliveryType === "scheduled"
            ? `Schedule this notification for all active registered devices on ${scheduleDate} at ${scheduleTime} ${timeZone}?`
            : "Send this notification to all active registered devices now?",
        )
      )
        return;
      const imageUrl = imageFile ? await uploadPushNotificationImage(imageFile) : null;
      const common = {
        title,
        message,
        confirmedProductionSend: allUsers,
        audience: { all: allUsers, roles: allUsers ? [] : roles },
        translations: Object.fromEntries(
          Object.entries(translations).filter(
            ([, value]) => value.title.trim() && value.message.trim(),
          ),
        ) as Partial<Record<NotificationLanguage, NotificationTranslation>>,
        imageUrl,
      };

      if (deliveryType === "scheduled") {
        const scheduledAt = zonedDateTimeToIso(scheduleDate, scheduleTime, timeZone.trim());
        const scheduledLocal = `${scheduleDate}T${scheduleTime}`;
        const record = await schedulePushNotification({
          ...common,
          deliveryType: "scheduled",
          scheduledAt,
          scheduledLocal,
          timeZone: timeZone.trim(),
        });
        await queryClient.invalidateQueries({ queryKey: ["push-notifications"] });
        toast.success(`Notification ${record.status.toLowerCase()}.`);
        resetForm();
        return;
      }

      const record = await createPushNotification({
        ...common,
        deliveryType: "immediate",
      });
      const result = await sendPushNotification(record.id, allUsers);
      await queryClient.invalidateQueries({ queryKey: ["push-notifications"] });

      if (result.status === "Sent") {
        toast.success(
          `FCM accepted ${result.acceptedCount} of ${result.targetCount} sends. This does not confirm device display or reading.`,
        );
      } else if (result.status === "unconfirmed") {
        toast.warning("FCM acceptance is uncertain. Review the batch results before resending.");
      } else if (result.status === "Partially Failed") {
        toast.error(
          `Partially failed: FCM accepted ${result.acceptedCount}; ${result.failedCount} failed.`,
        );
      } else {
        toast.error(
          result.error ||
            `Send failed: ${result.failedCount} failed and ${result.acceptedCount} were accepted.`,
        );
      }
      resetForm();
    } catch (requestError) {
      await queryClient.invalidateQueries({ queryKey: ["push-notifications"] });
      toast.error(getErrorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const openDetails = async (record: PushNotificationRecord) => {
    setDetailOpen(true);
    setDetail(null);
    setDetailLoading(true);
    try {
      setDetail(await getPushNotification(record.id));
    } catch (requestError) {
      toast.error(getErrorMessage(requestError));
      setDetailOpen(false);
    } finally {
      setDetailLoading(false);
    }
  };

  const cancelScheduled = async (record: PushNotificationRecord) => {
    setBusy(true);
    try {
      await cancelPushNotification(record.id);
      await queryClient.invalidateQueries({ queryKey: ["push-notifications"] });
      toast.success("The scheduled notification was cancelled.");
    } catch (requestError) {
      toast.error(getErrorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <Card className="rounded-3xl border p-5 shadow-sm sm:p-6">
        <div className="mb-5">
          <h2 className="flex items-center gap-2 text-base font-bold">
            <Send className="h-4 w-4 text-primary" />
            Create Push Notification
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Send immediately or schedule delivery. FCM acceptance is not a device delivery or read
            receipt.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-6">
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold">Languages</h3>
                <p className="text-xs text-muted-foreground">
                  English is the source. Missing recipient translations fall back to English.
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                onClick={handleTranslate}
                disabled={translating || busy}
                className="gap-2 rounded-xl"
              >
                {translating ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                ) : (
                  <Languages className="h-4 w-4" />
                )}
                Translate English to Tamil and Hindi
              </Button>
            </div>
            <div className="grid gap-3 lg:grid-cols-3">
              {(
                [
                  ["en", "English"],
                  ["ta", "Tamil"],
                  ["hi", "Hindi"],
                ] as const
              ).map(([code, label]) => (
                <LanguageEditor
                  key={code}
                  code={code}
                  label={label}
                  value={translations[code]}
                  onChange={(field, value) => updateTranslation(code, field, value)}
                />
              ))}
            </div>
          </section>

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="space-y-3">
              <div>
                <h3 className="text-sm font-semibold">Audience</h3>
                <p className="text-xs text-muted-foreground">
                  Select one or more roles, or target all eligible users.
                </p>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {ROLE_OPTIONS.map((option) => (
                  <label
                    key={option.value}
                    className="flex cursor-pointer items-center gap-3 rounded-xl border p-3 text-sm hover:bg-muted/40"
                  >
                    <Checkbox
                      checked={roles.includes(option.value)}
                      disabled={allUsers || busy}
                      onCheckedChange={(checked) => toggleRole(option.value, checked === true)}
                    />
                    <span>{option.label}</span>
                  </label>
                ))}
                <label className="flex cursor-pointer items-center gap-3 rounded-xl border p-3 text-sm hover:bg-muted/40 sm:col-span-2">
                  <Checkbox
                    checked={allUsers}
                    disabled={busy}
                    onCheckedChange={(checked) => {
                      setAllUsers(checked === true);
                      if (checked === true) setRoles([]);
                    }}
                  />
                  <span className="font-medium">
                    All active registered devices (Farmer, Veterinarian, and Seller)
                  </span>
                </label>
              </div>
            </section>

            <section className="space-y-3">
              <div>
                <h3 className="text-sm font-semibold">Delivery</h3>
                <p className="text-xs text-muted-foreground">
                  Scheduled messages are dispatched by the backend scheduler.
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="notification-delivery">Delivery type</Label>
                <select
                  id="notification-delivery"
                  value={deliveryType}
                  disabled={busy}
                  onChange={(event) =>
                    setDeliveryType(event.target.value as "immediate" | "scheduled")
                  }
                  className="h-10 w-full rounded-xl border bg-background px-3 text-sm"
                >
                  <option value="immediate">Send now</option>
                  <option value="scheduled">Schedule</option>
                </select>
              </div>
              {deliveryType === "scheduled" && (
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="notification-date">Date</Label>
                    <Input
                      id="notification-date"
                      type="date"
                      min={localDateValue(new Date())}
                      value={scheduleDate}
                      onChange={(event) => setScheduleDate(event.target.value)}
                      disabled={busy}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="notification-time">Time</Label>
                    <Input
                      id="notification-time"
                      type="time"
                      value={scheduleTime}
                      onChange={(event) => setScheduleTime(event.target.value)}
                      disabled={busy}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="notification-time-zone">Time zone</Label>
                    <Input
                      id="notification-time-zone"
                      list="notification-time-zones"
                      value={timeZone}
                      onChange={(event) => setTimeZone(event.target.value)}
                      placeholder="Asia/Kolkata"
                      disabled={busy}
                    />
                    <datalist id="notification-time-zones">
                      {TIME_ZONES.map((zone) => (
                        <option key={zone} value={zone} />
                      ))}
                    </datalist>
                  </div>
                </div>
              )}
              <div className="space-y-2">
                <Label htmlFor="notification-image">Notification image (optional)</Label>
                <div className="flex flex-wrap items-center gap-3">
                  <Input
                    id="notification-image"
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    disabled={busy}
                    onChange={(event) => {
                      const file = event.target.files?.[0] || null;
                      if (file && file.size > 5 * 1024 * 1024) {
                        toast.error("Notification images must be 5 MB or smaller.");
                        event.target.value = "";
                        setImageFile(null);
                        return;
                      }
                      setImageFile(file);
                    }}
                    className="max-w-md"
                  />
                  {imageFile && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => setImageFile(null)}
                      className="gap-1"
                    >
                      <X className="h-3.5 w-3.5" /> Remove
                    </Button>
                  )}
                  {!imageFile && <ImagePlus className="h-4 w-4 text-muted-foreground" />}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  JPEG, PNG, or WebP; maximum 5 MB.
                </p>
              </div>
            </section>
          </div>

          <div className="flex flex-wrap justify-end gap-2 border-t pt-4">
            <Button type="button" variant="outline" disabled={busy} onClick={resetForm}>
              Clear
            </Button>
            <Button type="submit" disabled={busy || translating} className="gap-2 rounded-xl">
              {busy ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : deliveryType === "scheduled" ? (
                <CalendarClock className="h-4 w-4" />
              ) : (
                <Send className="h-4 w-4" />
              )}
              {busy
                ? "Processing…"
                : deliveryType === "scheduled"
                  ? "Schedule Notification"
                  : "Send Now"}
            </Button>
          </div>
        </form>
      </Card>

      <Card className="rounded-3xl border p-5 shadow-sm sm:p-6">
        <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-base font-bold">Notification History</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              FCM acceptance counts are not delivery or read receipts.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refetch()}
            disabled={isLoading}
            className="gap-2 rounded-xl"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>

        <div className="mb-4 grid gap-3 sm:grid-cols-2">
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search title, message, or audience"
            aria-label="Search notification history"
          />
          <select
            value={filter}
            onChange={(event) => setFilter(event.target.value as typeof filter)}
            aria-label="Filter notification status"
            className="h-10 rounded-xl border bg-background px-3 text-sm"
          >
            {HISTORY_FILTERS.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </div>

        {isError ? (
          <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
            Could not load notification history: {getErrorMessage(error)}
          </div>
        ) : isLoading ? (
          <div className="py-10 text-center text-sm text-muted-foreground">
            Loading notification history…
          </div>
        ) : visibleHistory.length === 0 ? (
          <div className="rounded-2xl border border-dashed p-10 text-center text-sm text-muted-foreground">
            No notifications match this filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-left text-xs">
              <thead className="bg-muted/40 text-muted-foreground">
                <tr>
                  <th className="px-3 py-3 font-medium">Notification</th>
                  <th className="px-3 py-3 font-medium">Audience</th>
                  <th className="px-3 py-3 font-medium">Delivery</th>
                  <th className="px-3 py-3 font-medium">Created</th>
                  <th className="px-3 py-3 font-medium">Scheduled</th>
                  <th className="px-3 py-3 font-medium">Sent</th>
                  <th className="px-3 py-3 font-medium">Status / FCM results</th>
                  <th className="px-3 py-3 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {visibleHistory.map((record) => (
                  <tr key={record.id} className="align-top hover:bg-muted/20">
                    <td className="max-w-[260px] px-3 py-3">
                      <div className="font-semibold">{record.title}</div>
                      <div className="mt-1 line-clamp-2 text-muted-foreground">
                        {record.message}
                      </div>
                    </td>
                    <td className="px-3 py-3">{audienceLabel(record)}</td>
                    <td className="px-3 py-3 capitalize">{record.deliveryType}</td>
                    <td className="whitespace-nowrap px-3 py-3">{formatDate(record.createdAt)}</td>
                    <td className="whitespace-nowrap px-3 py-3">
                      {record.deliveryType === "scheduled"
                        ? `${formatDate(record.scheduledAt)}${record.timeZone ? ` (${record.timeZone})` : ""}`
                        : "—"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3">{formatDate(record.sentAt)}</td>
                    <td className="px-3 py-3">
                      <Badge variant="outline" className={statusClass(record.status)}>
                        {record.status}
                      </Badge>
                      <div className="mt-1 text-muted-foreground">
                        FCM accepted {record.acceptedCount ?? 0} / {record.targetCount ?? 0}
                        {` · failed ${record.failedCount ?? 0}`}
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void openDetails(record)}
                          aria-label={`View ${record.title} details`}
                          className="h-8 gap-1 px-2"
                        >
                          <Eye className="h-3.5 w-3.5" /> Details
                        </Button>
                        {record.status === "Scheduled" && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => void cancelScheduled(record)}
                            className="h-8 px-2 text-destructive"
                          >
                            Cancel
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Dialog open={detailOpen} onOpenChange={setDetailOpen}>
        <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto rounded-3xl">
          <DialogHeader>
            <DialogTitle>Notification details</DialogTitle>
            <DialogDescription>
              Sending results report FCM acceptance, not device delivery or reading.
            </DialogDescription>
          </DialogHeader>
          {detailLoading ? (
            <div className="py-10 text-center text-sm text-muted-foreground">Loading details…</div>
          ) : detail ? (
            <NotificationDetails details={detail} />
          ) : (
            <div className="py-6 text-sm text-muted-foreground">
              No notification details are available.
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function NotificationDetails({ details }: { details: PushNotificationDetails }) {
  const record = details.notification;
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2">
        <DetailItem label="Status">
          <Badge variant="outline" className={statusClass(record.status)}>
            {record.status}
          </Badge>
        </DetailItem>
        <DetailItem label="Audience">{audienceLabel(record)}</DetailItem>
        <DetailItem label="Delivery type" value={record.deliveryType} />
        <DetailItem label="Created" value={formatDate(record.createdAt)} />
        <DetailItem
          label="Scheduled"
          value={
            record.scheduledAt ? `${formatDate(record.scheduledAt)} ${record.timeZone || ""}` : "—"
          }
        />
        <DetailItem label="Sent" value={formatDate(record.sentAt)} />
        <DetailItem
          label="Created by"
          value={record.createdBy?.email || record.createdBy?.uid || "—"}
        />
        <DetailItem
          label="FCM accepted / target"
          value={`${record.acceptedCount ?? 0} / ${record.targetCount ?? 0}`}
        />
        <DetailItem label="Failed" value={String(record.failedCount ?? 0)} />
      </div>

      {record.lastError && (
        <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          {record.lastError}
        </div>
      )}

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Saved translations</h3>
        <div className="grid gap-2 sm:grid-cols-3">
          {(["en", "ta", "hi"] as const).map((language) => {
            const copy = record.translations?.[language] || record.translations?.en;
            return (
              <div key={language} className="rounded-xl border p-3">
                <div className="mb-1 text-xs font-semibold uppercase">{language}</div>
                <div className="text-sm font-medium">{copy?.title || "—"}</div>
                <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">
                  {copy?.message || "—"}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Send result by role and language</h3>
        {details.deliveryResults.length === 0 ? (
          <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
            No FCM send result batches have been recorded yet.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl border">
            <table className="w-full min-w-[620px] text-left text-xs">
              <thead className="bg-muted/40">
                <tr>
                  <th className="px-3 py-2">Role / language</th>
                  <th className="px-3 py-2">Targeted</th>
                  <th className="px-3 py-2">FCM accepted</th>
                  <th className="px-3 py-2">Failed</th>
                  <th className="px-3 py-2">Invalid tokens deactivated</th>
                  <th className="px-3 py-2">Errors</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {details.deliveryResults.map((result) => (
                  <tr key={result.id}>
                    <td className="px-3 py-2 capitalize">
                      {result.role} / {result.language}
                    </td>
                    <td className="px-3 py-2">{result.targetCount}</td>
                    <td className="px-3 py-2">{result.acceptedCount}</td>
                    <td className="px-3 py-2">{result.failedCount}</td>
                    <td className="px-3 py-2">{result.invalidatedTokenCount}</td>
                    <td className="px-3 py-2">
                      {Object.entries(result.errorCodes || {})
                        .map(([code, count]) => `${code} (${count})`)
                        .join(", ") || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <p className="text-[11px] text-muted-foreground">
        FCM accepted indicates the messaging service accepted a send request. It does not confirm
        that a device displayed or read the notification.
      </p>
    </div>
  );
}

function DetailItem({
  label,
  value,
  children,
}: {
  label: string;
  value?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border p-3">
      <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 text-sm">{children || value || "—"}</div>
    </div>
  );
}
