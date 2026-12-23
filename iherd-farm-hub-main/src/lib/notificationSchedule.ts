import type { CampaignLanguage, CreateCampaignInput } from "./pushNotificationApi";

const languages = ["all", "en", "ta", "hi", "id", "kn", "pa", "mr"] satisfies CampaignLanguage[];

function readRows(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const field = /(?:"((?:[^"]|"")*)"|([^,"\n]*))(,|\n|$)/y;
  while (field.lastIndex < source.length) {
    const match = field.exec(source);
    if (!match) throw new Error(`Invalid CSV quotes in row ${rows.length + 1}.`);
    row.push((match[1]?.replace(/""/g, '"') ?? match[2]).trim());
    if (match[3] === "," && field.lastIndex < source.length) continue;
    if (match[3] === ",") row.push("");
    if (row.length > 1 || row[0]) rows.push(row);
    if (rows.length > 101) throw new Error("Upload at most 100 notifications at a time.");
    row = [];
  }
  return rows;
}

export async function parseSchedule(
  text: string,
  now = Date.now(),
): Promise<CreateCampaignInput[]> {
  const [header, ...rows] = readRows(text);
  if (
    header?.length < 6 ||
    header?.slice(0, 6).join(",").toLowerCase() !== "name,title,message,language,date,time"
  )
    throw new Error("Start with name,title,message,language,date,time.");
  const optional = header.slice(6);
  const reserved = new Set([
    "from",
    "message_type",
    "notification_id",
    "notificationid",
    "title",
    "body",
    "route",
    "destination",
    "image_url",
    "__proto__",
  ]);
  if (new Set(optional).size !== optional.length) throw new Error("Duplicate CSV column.");
  for (const column of optional) {
    if (["image_url", "destination", "topic", "channel_id", "sound_enabled"].includes(column))
      continue;
    if (!/^data\.[A-Za-z0-9_.-]{1,40}$/.test(column) || reserved.has(column.slice(5).toLowerCase()))
      throw new Error(`Unsupported or reserved column: ${column}. Use data.key for custom fields.`);
  }
  if (!rows.length) throw new Error("Add at least one notification.");
  const seen = new Set<string>();
  return Promise.all(
    rows.map(async (fields, i) => {
      const [name, title, message, code, date, time] = fields;
      const error = (reason: string) => new Error(`Row ${i + 2} — ${reason}`);
      if (fields.length !== header.length)
        throw error("Match the header count. Quote text containing commas.");
      const extra = Object.fromEntries(
        optional.map((column, index) => [column, fields[index + 6]]),
      );
      const {
        image_url: imageUrl,
        destination,
        topic,
        channel_id: channel,
        sound_enabled: sound,
      } = extra;
      if (imageUrl) {
        let url: URL;
        try {
          url = new URL(imageUrl);
        } catch {
          throw error("Invalid image URL.");
        }
        if (
          imageUrl.length > 2048 ||
          !["https:", "http:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.port
        )
          throw error("Use a public HTTP or HTTPS image URL without credentials or custom ports.");
      }
      if (destination && /^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(destination))
        throw error("Use an in-app destination, not an external URL.");
      if (topic && !/^[A-Za-z0-9_.~%-]{1,900}$/.test(topic)) throw error("Invalid FCM topic.");
      if (channel && !/^[A-Za-z0-9_-]{1,100}$/.test(channel)) throw error("Invalid channel ID.");
      if (sound && !/^(true|false)$/i.test(sound))
        throw error("Use true or false for sound_enabled.");
      const customData = optional
        .filter((c) => c.startsWith("data.") && extra[c])
        .map((c) => ({ key: c.slice(5), value: extra[c] }));
      if (destination) customData.unshift({ key: "destination", value: destination });
      if (customData.length > 20 || customData.some((item) => item.value.length > 1000))
        throw error(
          "Use up to 20 custom values including destination, each up to 1000 characters.",
        );
      if (!title || !message || title.length > 120 || message.length > 3000 || name.length > 100)
        throw error(
          "Provide a title (1–120 characters) and message (1–3000). Name may contain up to 100 characters.",
        );
      const language = languages.find((l) => l === code.toLowerCase());
      if (!language) throw error("Choose a language or explicitly enter all.");
      const scheduledLocal = date + "T" + time;
      const local = new Date(scheduledLocal + ":00Z");
      if (
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(scheduledLocal) ||
        !Number.isFinite(local.getTime()) ||
        local.toISOString().slice(0, 16) !== scheduledLocal
      )
        throw error("Use a valid YYYY-MM-DD date and HH:mm time (24-hour IST).");
      const instant = local.getTime() - 330 * 60000;
      if (instant < now + 60000) throw error("Choose a time at least one minute ahead.");
      const key = JSON.stringify([
        "schedule-v1",
        title,
        message,
        topic ? "topic:" + topic : language,
        scheduledLocal,
      ]);
      if (seen.has(key)) throw error("Duplicate notification, audience and time.");
      seen.add(key);
      // Keep the same backend submission ID across retries, even if rows are reordered.
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
      const requestId = Array.from(new Uint8Array(digest).slice(0, 18), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      return {
        requestId,
        action: "schedule" as const,
        deliveryType: "scheduled" as const,
        notificationName: name,
        title,
        message,
        imageUrl: imageUrl || undefined,
        topic: topic || undefined,
        targetType: topic ? ("topic" as const) : ("segment" as const),
        language,
        scheduledLocal,
        scheduledAt: new Date(instant).toISOString(),
        timeZone: "Asia/Kolkata",
        channelId: channel || "iherd_updates",
        soundEnabled: sound?.toLowerCase() !== "false",
        customData,
      };
    }),
  );
}
