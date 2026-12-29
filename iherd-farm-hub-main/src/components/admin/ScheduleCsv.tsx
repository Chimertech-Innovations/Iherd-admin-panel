import { useRef, useState } from "react";
import { Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { createCampaign, type CreateCampaignInput } from "@/lib/pushNotificationApi";
import { parseSchedule } from "@/lib/notificationSchedule";

export function ScheduleCsv({ refresh }: { refresh: () => Promise<void> }) {
  const [rows, setRows] = useState<CreateCampaignInput[]>([]);
  const [results, setResults] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState("");
  const count = Object.values(results).filter((x) => x === "Scheduled").length;
  function reset() {
    setFileName("");
    setRows([]);
    setResults({});
    setError("");
  }
  async function preview(file: File) {
    reset();
    setFileName(file.name);
    setBusy(true);
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error("Choose a CSV smaller than 2 MB.");
      setRows(
        await parseSchedule(
          new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()),
        ),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read this CSV. Use UTF-8.");
    } finally {
      setBusy(false);
    }
  }
  async function schedule() {
    if (
      rows.some(
        (r, i) => results[i] !== "Scheduled" && Date.parse(r.scheduledAt!) < Date.now() + 60000,
      )
    ) {
      setError(
        "A schedule is too close or has passed. Update the remaining rows and upload again.",
      );
      return;
    }
    setBusy(true);
    try {
      for (const [i, row] of rows.entries()) {
        if (results[i] === "Scheduled") continue;
        let status: string;
        try {
          const response = await createCampaign({ ...row, confirmedProductionSend: true });
          if (response.campaigns[0]?.status?.toLowerCase() !== "scheduled")
            throw new Error("Check campaign history to verify the status.");
          status = "Scheduled";
        } catch (e) {
          status =
            "Check history — " +
            (e instanceof Error ? e.message : "Scheduling could not be confirmed.");
        }
        setResults((prev) => ({ ...prev, [i]: status }));
      }
      await refresh();
    } catch {
      setError("Refresh the campaign list to see the latest results.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        reset();
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <Upload className="h-4 w-4" />
          Schedule CSV
        </Button>
      </DialogTrigger>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-3xl"
        onEscapeKeyDown={(e) => {
          if (busy) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Schedule notifications from CSV</DialogTitle>
          <DialogDescription>
            One campaign per row, up to 100. Use YYYY-MM-DD and 24-hour HH:mm in India Standard
            Time. Replace the sample dates before uploading.
          </DialogDescription>
        </DialogHeader>
        <a
          className="text-sm font-medium text-blue-600 underline"
          href="/notification-schedule.csv"
          download
        >
          Download sample CSV
        </a>
        <p className="text-sm">
          Use en, ta, hi, id, kn, pa, mr or <strong>all</strong> for all users. Save as UTF-8. Wrap
          messages containing commas in double quotes.
        </p>
        <p className="text-sm">
          Columns after time are optional. Replace sample image URLs and paths with your own or
          leave them blank. A topic overrides language targeting. Add data.key columns for extra app
          values. Sound defaults to true.
        </p>
        <div className="flex flex-wrap items-center gap-3 rounded-md border p-3">
          <Button type="button" disabled={busy} onClick={() => fileInput.current?.click()}>
            <Upload aria-hidden="true" className="h-4 w-4" />
            Choose File
          </Button>
          <span role="status" className="min-w-0 break-all text-sm text-muted-foreground">
            {fileName || "No CSV file selected"}
          </span>
        </div>
        <input
          ref={fileInput}
          hidden
          aria-label="Notification schedule CSV"
          type="file"
          accept=".csv,text/csv"
          disabled={busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void preview(file);
          }}
        />
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
        {rows.length > 0 && (
          <>
            <div className="max-h-72 overflow-auto rounded border">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 bg-gray-100 text-gray-900">
                  <tr>
                    {["Row", "Notification", "Audience", "Date and time (IST)", "Result"].map(
                      (x) => (
                        <th className="p-2" key={x}>
                          {x}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, i) => (
                    <tr key={row.requestId} className="border-t align-top">
                      <td className="p-2">{i + 2}</td>
                      <td className="max-w-64 break-words p-2">
                        <strong>{row.title}</strong>
                        <div className="whitespace-pre-wrap">{row.message}</div>
                        <div className="mt-1 break-all text-xs text-muted-foreground">
                          {row.imageUrl && <div>Image: {row.imageUrl}</div>}
                          {row.customData.map(({ key, value }) => (
                            <div key={key}>
                              {key}: {value}
                            </div>
                          ))}
                          <div>
                            {row.channelId} · Sound {row.soundEnabled ? "on" : "off"}
                          </div>
                        </div>
                      </td>
                      <td className="max-w-36 break-all p-2">
                        {row.topic
                          ? "Topic: " + row.topic
                          : row.language === "all"
                            ? "All users"
                            : row.language}
                      </td>
                      <td className="p-2">{row.scheduledLocal?.replace("T", " ")}</td>
                      <td className="p-2">{results[i] ?? "Ready"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p aria-live="polite" className="text-sm">
              {count} of {rows.length} scheduled.{" "}
              {busy
                ? "Keep this tab open until processing finishes."
                : count < rows.length
                  ? "Confirm the audiences above. Each campaign will send automatically at its scheduled time."
                  : "View or cancel these notifications in Campaigns."}
            </p>
            {count < rows.length && (
              <Button disabled={busy} onClick={schedule}>
                {busy
                  ? "Scheduling…"
                  : Object.keys(results).length
                    ? "Retry remaining rows"
                    : "Confirm and schedule " + rows.length}
              </Button>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
