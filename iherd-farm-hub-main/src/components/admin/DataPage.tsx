import { useMemo, useState, useEffect, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Search, Filter, Plus, Download, Calendar, MapPin, ArrowUpDown, Layers, RotateCcw, CalendarDays, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Card, CardLoader } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { PageHeader } from "./PageHeader";
import { StatusBadge } from "./StatusBadge";
import { DataLoadError, TableLoadingRows } from "./LoadingState";

import { getLocalizedText } from "@/lib/utils";
import { toast } from "sonner";

import { exportToCsv, type CsvColumn } from "@/lib/csvExport";

export type Column<T> = {
  key: keyof T | string;
  label: string;
  render?: (row: T) => ReactNode;
  className?: string;
  exportValue?: (row: T) => unknown;
};

export type KPI = {
  label: string;
  value: string | number;
  loading?: boolean;
  hint?: string;
  change?: string;
  up?: boolean;
};

type SearchEntry = { path: string; value: string };
type SortOption = "newest" | "oldest" | "state-asc" | "state-desc" | "loc-asc" | "loc-desc" | "name-asc" | "name-desc";
const SORT_OPTIONS: SortOption[] = ["newest", "oldest", "state-asc", "state-desc", "loc-asc", "loc-desc", "name-asc", "name-desc"];

const ALL_INDIAN_STATES = [
  "Andhra Pradesh",
  "Arunachal Pradesh",
  "Assam",
  "Bihar",
  "Chhattisgarh",
  "Delhi",
  "Goa",
  "Gujarat",
  "Haryana",
  "Himachal Pradesh",
  "Jharkhand",
  "Karnataka",
  "Kerala",
  "Madhya Pradesh",
  "Maharashtra",
  "Manipur",
  "Meghalaya",
  "Mizoram",
  "Nagaland",
  "Odisha",
  "Punjab",
  "Rajasthan",
  "Sikkim",
  "Tamil Nadu",
  "Telangana",
  "Tripura",
  "Uttar Pradesh",
  "Uttarakhand",
  "West Bengal",
];

const MONTHS = [
  { value: "all", label: "All Months" },
  { value: "1", label: "January" },
  { value: "2", label: "February" },
  { value: "3", label: "March" },
  { value: "4", label: "April" },
  { value: "5", label: "May" },
  { value: "6", label: "June" },
  { value: "7", label: "July" },
  { value: "8", label: "August" },
  { value: "9", label: "September" },
  { value: "10", label: "October" },
  { value: "11", label: "November" },
  { value: "12", label: "December" },
];

const SEARCH_FIELDS = [
  "email", "userEmail", "authEmail", "farmerEmail", "sellerEmail", "vetEmail", "emailAddress", "mail",
  "phone", "phoneNumber", "userPhone", "authPhone", "farmerPhone", "sellerPhone", "vetPhone", "buyerPhone",
  "uid", "id", "userId", "farmerId", "sellerId", "vetId", "orderId", "trackingId", "carrierName", "courierPartner", "invoiceNumber",
  "tagNo", "rfid", "cattleId", "breed", "species", "cattleName", "title",
  "sku", "sellerName", "shopName", "storeName", "productName",
  "name", "fullName", "ownerName", "doctorName", "displayName", "buyerName",
  "role", "roles", "status", "paymentStatus", "category",
  "village", "district", "city", "state", "location", "address", "buyerAddress",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getValue(row: unknown, key: string): unknown {
  return isRecord(row) ? row[key] : undefined;
}

function getPathValue(row: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, segment) => getValue(value, segment), row);
}

function getText(value: unknown): string {
  const text = getLocalizedText(value, "").trim();
  return text === "—" ? "" : text;
}

function extractTime(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : 0;
  }
  if (typeof value === "string") {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : 0;
  }
  if (isRecord(value)) {
    const toMillis = value.toMillis;
    if (typeof toMillis === "function") {
      const time = toMillis.call(value);
      return typeof time === "number" && Number.isFinite(time) ? time : 0;
    }
    const seconds = value._seconds ?? value.seconds;
    if (typeof seconds === "number" && Number.isFinite(seconds)) return seconds * 1000;
  }
  return 0;
}

function getRowTimestamp(row: unknown): number {
  for (const key of ["rawTimestamp", "createdAt", "created_at", "timestamp", "joined", "date"]) {
    const time = extractTime(getValue(row, key));
    if (time > 0) return time;
  }
  return 0;
}

function getRowLocation(row: unknown): string {
  const locationValue = getValue(row, "location");
  const locationText = typeof locationValue === "string" ? getText(locationValue) : "";
  if (locationText) return locationText;
  const address = getValue(row, "address");
  const shippingAddress = getValue(row, "shippingAddress");
  const deliveryAddress = getValue(row, "deliveryAddress");
  const locationRecord = locationValue;
  const parts = [
    getValue(row, "village"),
    getValue(row, "district"),
    getValue(row, "city"),
    getValue(row, "state"),
    getValue(row, "clinicState"),
    getValue(address, "village"),
    getValue(address, "district"),
    getValue(address, "city"),
    getValue(address, "state"),
    getValue(shippingAddress, "city"),
    getValue(shippingAddress, "district"),
    getValue(shippingAddress, "state"),
    getValue(deliveryAddress, "city"),
    getValue(deliveryAddress, "district"),
    getValue(deliveryAddress, "state"),
    getValue(locationRecord, "village"),
    getValue(locationRecord, "district"),
    getValue(locationRecord, "city"),
    getValue(locationRecord, "state"),
    typeof address === "string" ? address : undefined,
  ]
    .map(getText)
    .filter(Boolean);

  return Array.from(new Map(parts.map((part) => [part.toLowerCase(), part])).values()).join(", ") || "—";
}

function extractRowState(row: unknown): string {
  const rawOrder = getValue(row, "rawOrder");
  const address = getValue(row, "address");
  const shippingAddress = getValue(row, "shippingAddress");
  const rawOrderAddress = getValue(rawOrder, "shippingAddress");
  const deliveryAddress = getValue(row, "deliveryAddress");
  const farms = getValue(row, "farms");
  const farmer = getValue(row, "farmer");
  const seller = getValue(row, "seller");
  const veterinarian = getValue(row, "veterinarian");
  const raw = getValue(row, "raw");
  const locationValue = getValue(row, "location");

  const candidates = [
    getValue(row, "state"),
    getValue(row, "stateName"),
    getValue(row, "stateCode"),
    getValue(shippingAddress, "state"),
    getValue(shippingAddress, "stateCode"),
    getValue(rawOrderAddress, "state"),
    getValue(rawOrderAddress, "stateCode"),
    getValue(deliveryAddress, "state"),
    getValue(address, "state"),
    getValue(row, "clinicState"),
    getValue(row, "farmerState"),
    getValue(farms, "state"),
    getValue(farmer, "state"),
    getValue(seller, "state"),
    getValue(veterinarian, "state"),
    getValue(raw, "state"),
    getValue(locationValue, "state"),
  ];
  const state = candidates.map(getText).find(Boolean);
  if (state) return state;

  const buyerAddress = getValue(row, "buyerAddress");
  const locationText = getText(locationValue);
  const addressText = typeof buyerAddress === "string" ? buyerAddress : locationText;
  return addressText.split(",").pop()?.trim() || "";
}

function extractRowName(row: unknown): string {
  const candidates = [
    "name",
    "displayName",
    "title",
    "fullName",
    "farmerName",
    "shopName",
    "doctorName",
    "buyerName",
    "sellerName",
    "breed",
  ];
  for (const key of candidates) {
    const text = getText(getValue(row, key));
    if (text) return text;
  }
  return "";
}

function collectSearchEntries(
  value: unknown,
  path = "",
  depth = 0,
  entries: SearchEntry[] = [],
  seen = new WeakSet<object>(),
): SearchEntry[] {
  if (value === null || value === undefined || depth > 5) return entries;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const text = String(value).trim().toLowerCase();
    if (text) entries.push({ path: path.toLowerCase(), value: text });
    return entries;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    if (Number.isFinite(time)) entries.push({ path: path.toLowerCase(), value: value.toISOString().toLowerCase() });
    return entries;
  }
  if (typeof value !== "object" || seen.has(value)) return entries;

  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectSearchEntries(item, `${path}.${index}`, depth + 1, entries, seen));
  } else {
    Object.entries(value).forEach(([key, item]) =>
      collectSearchEntries(item, path ? `${path}.${key}` : key, depth + 1, entries, seen),
    );
  }
  return entries;
}

function isSortOption(value: string): value is SortOption {
  return SORT_OPTIONS.includes(value as SortOption);
}

export type DynamicKpisFn<T extends object> = (filteredData: T[], activeFilter: string, allData: T[]) => KPI[];

export function DataPage<T extends object>({
  title,
  description,
  data,
  columns,
  statusKey = "status",
  filters = [],
  statusOptions,
  kpis,
  stats,
  searchPlaceholder = "Search...",
  searchKeys,
  primaryAction,
  onPrimaryAction,
  rowHref,
  isLoading = false,
  error,
  onRetry,
  loadingAccounts = false,
  incomplete = false,
  exportFilename,
  onExport,
  customExportColumns,
  locationOptions,
  hideStatusFilter = false,
  hideStateFilter = false,
  beforeSearch,
  hideLocationFilter = false,
}: {
  title: string;
  description?: string;
  data: T[];
  columns: Column<T>[];
  statusKey?: string;
  filters?: string[];
  statusOptions?: string[];
  kpis?: KPI[] | DynamicKpisFn<T>;
  stats?: KPI[] | DynamicKpisFn<T>;
  searchPlaceholder?: string;
  searchKeys?: string[];
  primaryAction?: ReactNode;
  onPrimaryAction?: () => void;
  rowHref?: (row: T) => string | undefined;
  isLoading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  loadingAccounts?: boolean;
  incomplete?: boolean;
  exportFilename?: string;
  onExport?: (exportData: T[]) => void;
  customExportColumns?: CsvColumn<T>[];
  locationOptions?: string[];
  hideStatusFilter?: boolean;
  hideStateFilter?: boolean;
  beforeSearch?: ReactNode;
  hideLocationFilter?: boolean;
}) {
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("all");
  const [selectedYear, setSelectedYear] = useState<string>("all");
  const [selectedMonth, setSelectedMonth] = useState<string>("all");
  const [startDate, setStartDate] = useState<string>("");
  const [endDate, setEndDate] = useState<string>("");
  const [selectedState, setSelectedState] = useState("all");
  const [stateSearch, setStateSearch] = useState("");
  const [locationSearch, setLocationSearch] = useState("");
  const [locationFilter, setLocationFilter] = useState("all");
  const [sortBy, setSortBy] = useState<SortOption>("newest");
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(100);
  const records = useMemo(
    () => (Array.isArray(data) ? data.filter((row): row is T => typeof row === "object" && row !== null && !Array.isArray(row)) : []),
    [data],
  );
  const hasSearch = Boolean(q.trim());
  const searchIndex = useMemo(
    () =>
      records.map((row) => {
        const entries: SearchEntry[] = [];
        if (!hasSearch) return { row, entries };
        SEARCH_FIELDS.forEach((field) => collectSearchEntries(getValue(row, field), field, 0, entries));
        (searchKeys || []).forEach((field) =>
          collectSearchEntries(getValue(row, field), field, 0, entries),
        );
        collectSearchEntries(getValue(row, "items"), "items", 0, entries);
        collectSearchEntries(getValue(getValue(row, "rawOrder"), "items"), "rawOrder.items", 0, entries);
        return { row, entries };
      }),
    [records, searchKeys, hasSearch],
  );

  useEffect(() => {
    setCurrentPage(1);
  }, [q, filter, selectedYear, selectedMonth, startDate, endDate, selectedState, locationFilter, sortBy]);

  const effectiveFilters = (statusOptions && statusOptions.length > 0) ? statusOptions : filters;

  // Dynamic Year options
  const detectedYears = useMemo(() => {
    const set = new Set<string>();
    const currentYear = new Date().getFullYear();
    for (let y = currentYear; y >= currentYear - 3; y--) {
      set.add(String(y));
    }
    records.forEach((row) => {
      const ts = getRowTimestamp(row);
      if (ts > 0) {
        const y = new Date(ts).getFullYear();
        if (!isNaN(y)) set.add(String(y));
      }
    });
    return Array.from(set).sort((a, b) => Number(b) - Number(a));
  }, [records]);

  // Dedicated States list (Indian States + any states in data)
  const detectedStates = useMemo(() => {
    const set = new Set<string>();
    records.forEach((row) => {
      const s = extractRowState(row);
      if (s) set.add(s);
    });
    ALL_INDIAN_STATES.forEach((st) => set.add(st));
    return Array.from(set).sort();
  }, [records]);

  // Search filtered states for State Select Dropdown
  const filteredStateOptions = useMemo(() => {
    if (!stateSearch.trim()) return detectedStates;
    const clean = stateSearch.toLowerCase().trim();
    return detectedStates.filter((st) => st.toLowerCase().includes(clean));
  }, [detectedStates, stateSearch]);

  // Extract unique city/district locations from data
  const detectedLocations = useMemo(() => {
    if (locationOptions && locationOptions.length > 0) {
      return Array.from(new Set(locationOptions.map(getText).filter(Boolean))).sort();
    }
    const set = new Set<string>();
    
    records.forEach((row) => {
      const loc = getRowLocation(row);
      if (loc !== "—") set.add(loc);
    });

    return Array.from(set).sort();
  }, [records, locationOptions]);

  // Filter city options based on locationSearch input
  const filteredLocationOptions = useMemo(() => {
    if (!locationSearch.trim()) return detectedLocations;
    const clean = locationSearch.toLowerCase().trim();
    return detectedLocations.filter((loc) =>
      loc.toLowerCase().includes(clean)
    );
  }, [detectedLocations, locationSearch]);

  const filteredAndSorted = useMemo(() => {
    const queryClean = q.trim().toLowerCase();
    const queryDigits = queryClean.replace(/\D/g, "");
    const isEmailQuery = queryClean.includes("@");
    const isPhoneQuery = !isEmailQuery && queryDigits.length >= 3 && /^[+\d\s()-]+$/.test(queryClean);
    const selectedFilter = filter.toLowerCase();
    const cleanSelectedState = selectedState.toLowerCase().trim();
    const cleanLocationFilter = locationFilter.toLowerCase();

    const res = searchIndex
      .filter(({ row, entries }) => {
        let matchQ = true;
        if (queryClean) {
          const queryEntries = isEmailQuery
            ? entries.filter((entry) => /email|mail/i.test(entry.path))
            : entries;
          matchQ = queryEntries.some((entry) => {
            if (entry.value.includes(queryClean)) return true;
            if (
              isPhoneQuery &&
              (entry.path.includes("phone") || entry.path.endsWith("tagno") || entry.path.endsWith("rfid"))
            ) {
              return entry.value.replace(/\D/g, "").includes(queryDigits);
            }
            return false;
          });
        }
        if (!matchQ) return false;

        const rowStatus = getText(getValue(row, statusKey)).toLowerCase();
        const roles = getValue(row, "roles");
        const roleValues = Array.isArray(roles) ? roles.map(getText).map((role) => role.toLowerCase()) : [];
        if (selectedFilter !== "all" && rowStatus !== selectedFilter && !roleValues.includes(selectedFilter)) {
          return false;
        }

        const timestamp = getRowTimestamp(row);
        const hasDateFilter = selectedYear !== "all" || selectedMonth !== "all" || Boolean(startDate || endDate);
        if (hasDateFilter && timestamp <= 0) return false;
        if (timestamp > 0) {
          const date = new Date(timestamp);
          if (!Number.isFinite(date.getTime())) return false;
          const year = String(date.getFullYear());
          const month = String(date.getMonth() + 1);
          const dateText = [
            year,
            String(date.getMonth() + 1).padStart(2, "0"),
            String(date.getDate()).padStart(2, "0"),
          ].join("-");
          if (selectedYear !== "all" && year !== selectedYear) return false;
          if (selectedMonth !== "all" && month !== selectedMonth) return false;
          if (startDate && dateText < startDate) return false;
          if (endDate && dateText > endDate) return false;
        }

        const rowLocation = getRowLocation(row).toLowerCase();
        if (selectedState !== "all") {
          const stateValues = [
            extractRowState(row),
            getText(getValue(row, "state")),
            getText(getValue(row, "clinicState")),
            getText(getValue(row, "farmerState")),
            getText(getValue(row, "buyerAddress")),
            rowLocation,
          ];
          if (!stateValues.some((value) => value.toLowerCase().includes(cleanSelectedState))) return false;
        }
        return locationFilter === "all" || rowLocation.includes(cleanLocationFilter);
      })
      .map(({ row }) => row);

    // Apply Sorting
    return res.sort((a, b) => {
      if (sortBy === "newest") {
        return getRowTimestamp(b) - getRowTimestamp(a);
      }
      if (sortBy === "oldest") {
        return getRowTimestamp(a) - getRowTimestamp(b);
      }
      if (sortBy === "state-asc") {
        const stateA = extractRowState(a);
        const stateB = extractRowState(b);
        if (!stateA && !stateB) return 0;
        if (!stateA) return 1;
        if (!stateB) return -1;
        return stateA.localeCompare(stateB, undefined, { sensitivity: "base" });
      }
      if (sortBy === "state-desc") {
        const stateA = extractRowState(a);
        const stateB = extractRowState(b);
        if (!stateA && !stateB) return 0;
        if (!stateA) return 1;
        if (!stateB) return -1;
        return stateB.localeCompare(stateA, undefined, { sensitivity: "base" });
      }
      if (sortBy === "loc-asc") {
        const locA = getRowLocation(a);
        const locB = getRowLocation(b);
        if ((!locA || locA === "—") && (!locB || locB === "—")) return 0;
        if (!locA || locA === "—") return 1;
        if (!locB || locB === "—") return -1;
        return locA.localeCompare(locB, undefined, { sensitivity: "base" });
      }
      if (sortBy === "loc-desc") {
        const locA = getRowLocation(a);
        const locB = getRowLocation(b);
        if ((!locA || locA === "—") && (!locB || locB === "—")) return 0;
        if (!locA || locA === "—") return 1;
        if (!locB || locB === "—") return -1;
        return locB.localeCompare(locA, undefined, { sensitivity: "base" });
      }
      if (sortBy === "name-asc") {
        const nameA = extractRowName(a);
        const nameB = extractRowName(b);
        if (!nameA && !nameB) return 0;
        if (!nameA) return 1;
        if (!nameB) return -1;
        return nameA.localeCompare(nameB, undefined, { sensitivity: "base", numeric: true });
      }
      if (sortBy === "name-desc") {
        const nameA = extractRowName(a);
        const nameB = extractRowName(b);
        if (!nameA && !nameB) return 0;
        if (!nameA) return 1;
        if (!nameB) return -1;
        return nameB.localeCompare(nameA, undefined, { sensitivity: "base", numeric: true });
      }
      return 0;
    });
  }, [searchIndex, q, filter, selectedYear, selectedMonth, startDate, endDate, selectedState, locationFilter, sortBy, statusKey]);

  const filtered = filteredAndSorted;

  const effectiveKpis = useMemo(() => {
    const raw = kpis || stats;
    if (typeof raw === "function") {
      return raw(filteredAndSorted, filter, records);
    }
    return raw;
  }, [kpis, stats, filteredAndSorted, filter, records]);

  const totalRecords = filtered.length;
  const totalPages = pageSize === -1 ? 1 : Math.max(1, Math.ceil(totalRecords / (pageSize || 1)));
  const validCurrentPage = Math.min(Math.max(1, currentPage), totalPages);

  useEffect(() => {
    if (currentPage > totalPages) setCurrentPage(totalPages);
  }, [currentPage, totalPages]);

  const displayedRows = useMemo(() => {
    if (pageSize === -1) return filtered;
    const start = (validCurrentPage - 1) * pageSize;
    return filtered.slice(start, start + pageSize);
  }, [filtered, validCurrentPage, pageSize]);

  const isAnyFilterActive =
    q !== "" ||
    filter !== "all" ||
    selectedYear !== "all" ||
    selectedMonth !== "all" ||
    startDate !== "" ||
    endDate !== "" ||
    selectedState !== "all" ||
    locationFilter !== "all";

  const handleResetFilters = () => {
    setQ("");
    setFilter("all");
    setSelectedYear("all");
    setSelectedMonth("all");
    setStartDate("");
    setEndDate("");
    setSelectedState("all");
    setStateSearch("");
    setLocationFilter("all");
    setLocationSearch("");
    setSortBy("newest");
    setCurrentPage(1);
  };

  const handleExport = () => {
    const exportData = filtered; // Strictly export filtered dataset

    if (onExport) {
      onExport(exportData);
      return;
    }

    const filename = exportFilename || title.toLowerCase().replace(/[^a-z0-9]/g, "_");
    const exportCols: CsvColumn<T>[] = customExportColumns || columns
      .filter((c) => c.key !== "actions" && c.label !== "Actions")
      .map((c) => ({
        header: c.label,
        key: String(c.key),
        accessor: c.exportValue || ((row: T) => {
          if (isRecord(row) && String(c.key) in row) return row[String(c.key)];
          return "";
        }),
      }));

    exportToCsv({
      filename: `${filename}_filtered_${new Date().toISOString().slice(0, 10)}`,
      data: exportData,
      columns: exportCols,
    });
    toast.success(`Successfully exported ${exportData.length} records to CSV!`);
  };
  const hasError = error !== undefined && error !== null;

  return (
    <div>
      <PageHeader
        title={title}
        description={description}
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5 font-semibold text-xs bg-card hover:bg-muted"
              onClick={handleExport}
              disabled={isLoading || loadingAccounts || incomplete || records.length === 0}
              title={`Download CSV containing ${filtered.length} filtered rows`}
            >
              <Download className="h-4 w-4 text-emerald-600" /> Export CSV{!loadingAccounts && !incomplete && ` (${filtered.length})`}
            </Button>
            {typeof primaryAction === "string" ? (
              primaryAction && onPrimaryAction ? (
                <Button size="sm" onClick={onPrimaryAction} className="gap-1.5 bg-gradient-to-br from-primary to-primary-glow">
                  <Plus className="h-4 w-4" /> {primaryAction}
                </Button>
              ) : null
            ) : (
              primaryAction
            )}
          </>
        }
      />

      {hasError && records.length > 0 && (
        <div className="mb-4 rounded-xl border border-destructive/30 bg-destructive/5 p-3">
          <DataLoadError error={error} onRetry={onRetry} />
        </div>
      )}

      {effectiveKpis && effectiveKpis.length > 0 && (
        <div data-summary-grid="" className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
          {effectiveKpis.map((k) => {
            const pending = k.loading ?? (isLoading || k.value === "…");
            return (
              <Card key={k.label} className="p-4 rounded-2xl relative overflow-hidden">
                <div className="text-xs uppercase tracking-wide text-muted-foreground">
                  {k.label}
                </div>
                {incomplete && !loadingAccounts ? (
                  <div className="mt-1 text-lg font-semibold text-muted-foreground">Unavailable</div>
                ) : pending ? (
                  <div className="mt-1"><CardLoader /></div>
                ) : (
                  <div className="mt-1 text-2xl font-bold text-foreground">{k.value}</div>
                )}
                {!pending && !incomplete && (k.hint || k.change) && (
                  <div className={`text-xs mt-1 ${k.change ? (k.up ? 'text-emerald-500 font-medium' : 'text-muted-foreground') : 'text-muted-foreground'}`}>
                    {k.change || k.hint}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}

      <Card className="rounded-2xl overflow-hidden relative shadow-sm">
        <div className="flex flex-col gap-3 p-4 border-b space-y-2 md:space-y-0">
          {beforeSearch}
          {/* Top Row: Search input + Live Filtered Count Badge + Clear Filters */}
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="relative min-w-0 md:w-80">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={searchPlaceholder}
                className="pl-9 text-xs"
                disabled={isLoading}
              />
            </div>

            {/* Live Filter Count Indicator Badge */}
            <div data-result-count="" className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-primary/10 text-primary font-semibold text-xs border border-primary/20 shadow-xs">
                <Layers className="h-3.5 w-3.5" />
                <span>
                  {loadingAccounts || incomplete ? (
                    <span role="status" className="inline-flex items-center gap-1.5">
                      {loadingAccounts && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                      {loadingAccounts ? "Loading directory…" : "Partial directory"}
                      {records.length > 0 && ` · ${records.length.toLocaleString()} available`}
                    </span>
                  ) : isLoading ? (
                    "Loading records…"
                  ) : (
                    <>
                      Showing <b>{filtered.length}</b> of {records.length} records
                    </>
                  )}
                </span>
              </span>

              {isAnyFilterActive && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleResetFilters}
                  className="h-8 text-xs text-rose-600 hover:text-rose-700 hover:bg-rose-50 dark:hover:bg-rose-950/30 gap-1 rounded-xl"
                  title="Clear all active filters"
                >
                  <RotateCcw className="h-3.5 w-3.5" /> Clear Filters
                </Button>
              )}
            </div>
          </div>

          {/* Quick Filter Pill Buttons (e.g. All, Product, Cattle) */}
          {!hideStatusFilter && effectiveFilters.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-[11px] font-semibold text-muted-foreground mr-1 flex items-center gap-1">
                <Filter className="h-3 w-3 text-amber-500" /> Filter:
              </span>
              <button
                type="button"
                onClick={() => setFilter("all")}
                className={`px-3 py-1 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
                  filter === "all"
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {statusKey === "itemType" ? "All (Product & Cattle)" : "All"} ({records.length})
              </button>
              {effectiveFilters.map((f) => {
                const fLower = f.toLowerCase();
                const count = records.filter((row) => {
                  const rowStatus = getText(getValue(row, statusKey)).toLowerCase();
                  const roles = getValue(row, "roles");
                  const hasRoleInArray =
                    Array.isArray(roles) && roles.some((role) => getText(role).toLowerCase() === fLower);
                  return rowStatus === fLower || hasRoleInArray;
                }).length;
                const isActive = filter === fLower;
                return (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setFilter(isActive ? "all" : fLower)}
                    className={`px-3 py-1 rounded-xl text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 ${
                      isActive
                        ? fLower === "product"
                          ? "bg-emerald-600 text-white shadow-xs"
                          : fLower === "cattle"
                          ? "bg-amber-600 text-white shadow-xs"
                          : "bg-primary text-primary-foreground shadow-xs"
                        : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    <span>{f}</span>
                    <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-bold ${
                      isActive ? "bg-white/20 text-white" : "bg-background/80 text-foreground"
                    }`}>
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Bottom Row: Filter Dropdowns (Date Presets, Year, Month, Specific Date, Location, Status, Sort) */}
          <div data-filter-controls="" className="flex flex-wrap items-center gap-2 pt-1">
            {/* 1. Year Selector */}
            <Select value={selectedYear} onValueChange={setSelectedYear} disabled={isLoading}>
              <SelectTrigger className="w-28 text-xs h-9">
                <CalendarDays className="h-3.5 w-3.5 mr-1 text-primary shrink-0" />
                <SelectValue placeholder="Year" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Years</SelectItem>
                {detectedYears.map((yr) => (
                  <SelectItem key={yr} value={yr}>
                    {yr}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* 2. Month Selector */}
            <Select value={selectedMonth} onValueChange={setSelectedMonth} disabled={isLoading}>
              <SelectTrigger className="w-32 text-xs h-9">
                <Calendar className="h-3.5 w-3.5 mr-1 text-indigo-500 shrink-0" />
                <SelectValue placeholder="Month" />
              </SelectTrigger>
              <SelectContent>
                {MONTHS.map((m) => (
                  <SelectItem key={m.value} value={m.value}>
                    {m.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* 3. Bounded Date Range Selector (From -> To, e.g. Day 1 to 13) */}
            <div data-date-range="" className="relative flex items-center bg-background rounded-xl border border-input shadow-xs h-9 px-2 text-xs">
              <CalendarDays className="h-3.5 w-3.5 mr-1 text-primary shrink-0" />
              <span className="text-[10px] text-muted-foreground font-semibold mr-1">From:</span>
              <input
                type="date"
                max={endDate || undefined}
                value={startDate}
                onChange={(e) => {
                  const nextStartDate = e.target.value;
                  setStartDate(nextStartDate);
                  if (nextStartDate && (!endDate || nextStartDate > endDate)) {
                    setEndDate(nextStartDate);
                  }
                }}
                className="bg-transparent text-xs font-medium border-0 focus:outline-none focus:ring-0 text-foreground cursor-pointer w-28"
                title="Select start date"
                disabled={isLoading}
              />
              <span className="text-[10px] text-muted-foreground font-semibold mx-1">To:</span>
              <input
                type="date"
                min={startDate || undefined}
                value={endDate}
                onChange={(e) => {
                  const nextEndDate = e.target.value;
                  setEndDate(nextEndDate);
                  if (nextEndDate && startDate && nextEndDate < startDate) {
                    setStartDate(nextEndDate);
                  }
                }}
                className="bg-transparent text-xs font-medium border-0 focus:outline-none focus:ring-0 text-foreground cursor-pointer w-28"
                title="Select end date"
                disabled={isLoading}
              />
              {(startDate || endDate) && (
                <button
                  onClick={() => {
                    setStartDate("");
                    setEndDate("");
                  }}
                  className="ml-1 text-muted-foreground hover:text-foreground text-xs font-bold p-0.5"
                  title="Clear date range"
                >
                  ✕
                </button>
              )}
            </div>

            {/* 4. Dedicated Searchable State Filter Dropdown */}
            {!hideStateFilter && (
              <Select value={selectedState} onValueChange={setSelectedState} disabled={isLoading}>
                <SelectTrigger className="w-36 text-xs h-9 font-medium">
                  <MapPin className="h-3.5 w-3.5 mr-1 text-emerald-500 shrink-0" />
                  <SelectValue placeholder="State" />
                </SelectTrigger>
                <SelectContent className="max-h-64 overflow-y-auto min-w-[200px]">
                  <div className="p-2 border-b sticky top-0 bg-popover z-10">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                      <Input
                        placeholder="Search state..."
                        value={stateSearch}
                        onChange={(e) => setStateSearch(e.target.value)}
                        className="h-8 text-xs pl-8 pr-2"
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                      />
                    </div>
                  </div>
                  <SelectItem value="all">All States</SelectItem>
                  {filteredStateOptions.map((st) => (
                    <SelectItem key={st} value={st}>
                      {st}
                    </SelectItem>
                  ))}
                  {filteredStateOptions.length === 0 && (
                    <div className="p-3 text-xs text-muted-foreground text-center">
                      No matching state found
                    </div>
                  )}
                </SelectContent>
              </Select>
            )}

            {/* 5. Searchable District / City Location Filter Dropdown */}
            {!hideLocationFilter && detectedLocations.length > 0 && (
              <Select value={locationFilter} onValueChange={setLocationFilter} disabled={isLoading}>
                <SelectTrigger className="w-40 text-xs h-9 font-medium">
                  <MapPin className="h-3.5 w-3.5 mr-1 text-teal-500 shrink-0" />
                  <SelectValue placeholder="City / District" />
                </SelectTrigger>
                <SelectContent className="max-h-64 overflow-y-auto min-w-[220px]">
                  <div className="p-2 border-b sticky top-0 bg-popover z-10">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                      <Input
                        placeholder="Search city/district..."
                        value={locationSearch}
                        onChange={(e) => setLocationSearch(e.target.value)}
                        className="h-8 text-xs pl-8 pr-2"
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                      />
                    </div>
                  </div>
                  <SelectItem value="all">All Cities & Districts</SelectItem>
                  {filteredLocationOptions.map((loc) => (
                    <SelectItem key={loc} value={loc}>
                      {loc}
                    </SelectItem>
                  ))}
                  {filteredLocationOptions.length === 0 && (
                    <div className="p-3 text-xs text-muted-foreground text-center">
                      No matching city or district found
                    </div>
                  )}
                </SelectContent>
              </Select>
            )}

            {/* 6. Status / Category Filter */}
            {!hideStatusFilter && effectiveFilters.length > 0 && (
              <Select value={filter} onValueChange={setFilter} disabled={isLoading}>
                <SelectTrigger className="w-36 text-xs h-9 font-medium">
                  <Filter className="h-3.5 w-3.5 mr-1 text-amber-500 shrink-0" />
                  <SelectValue placeholder={statusKey === "itemType" ? "All Types" : "All Status"} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">
                    {statusKey === "itemType" ? "All (Product & Cattle)" : "All Status"}
                  </SelectItem>
                  {effectiveFilters
                    .filter((f) => f.toLowerCase() !== "all" && f.toLowerCase() !== "all status")
                    .map((f) => (
                      <SelectItem key={f} value={f.toLowerCase()}>
                        {f}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            )}

            {/* 7. Sort By Dropdown */}
            <Select
              value={sortBy}
              onValueChange={(value) => {
                const option = SORT_OPTIONS.find((candidate) => candidate === value);
                if (option) setSortBy(option);
              }}
              disabled={isLoading}
            >
              <SelectTrigger className="w-40 text-xs h-9 font-medium ml-auto">
                <ArrowUpDown className="h-3.5 w-3.5 mr-1 text-sky-500 shrink-0" />
                <SelectValue placeholder="Sort By" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="newest">Sort: Newest First</SelectItem>
                <SelectItem value="oldest">Sort: Oldest First</SelectItem>
                <SelectItem value="state-asc">Sort: State (A to Z)</SelectItem>
                <SelectItem value="state-desc">Sort: State (Z to A)</SelectItem>
                <SelectItem value="loc-asc">Sort: City / District (A-Z)</SelectItem>
                <SelectItem value="loc-desc">Sort: City / District (Z-A)</SelectItem>
                <SelectItem value="name-asc">Sort: Name (A-Z)</SelectItem>
                <SelectItem value="name-desc">Sort: Name (Z-A)</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                {columns.map((c) => (
                  <TableHead key={String(c.key)} className={c.className}>
                    {c.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? (
                <TableLoadingRows columnCount={columns.length} />
              ) : hasError && records.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={columns.length} className="h-48 text-center">
                    <DataLoadError error={error} onRetry={onRetry} />
                  </TableCell>
                </TableRow>
              ) : displayedRows.length > 0 ? (
                displayedRows.map((row, i) => {
                  const href = rowHref?.(row);
                  return (
                    <TableRow
                      key={i}
                      className={href ? "cursor-pointer" : ""}
                      onClick={
                        href
                          ? (e) => {
                              const target = e.target as HTMLElement;
                              if (target.closest("a,button,input,select,[role=button]")) return;
                              navigate({ to: href });
                            }
                          : undefined
                      }
                    >
                      {columns.map((c) => (
                        <TableCell key={String(c.key)} className={c.className}>
                          {c.render
                            ? c.render(row)
                            : c.key === statusKey
                            ? <StatusBadge status={getLocalizedText(getValue(row, String(c.key)))} />
                            : getLocalizedText(getValue(row, String(c.key)))}
                        </TableCell>
                      ))}
                    </TableRow>
                  );
                })
              ) : (
                <TableRow>
                  <TableCell
                    colSpan={columns.length}
                    className="text-center text-muted-foreground py-12"
                  >
                    <div className="flex flex-col items-center justify-center gap-1.5">
                      <span className="text-sm font-medium">
                        {records.length === 0 ? "No records available" : "No results found"}
                      </span>
                      {records.length > 0 && (
                        <span className="text-xs text-muted-foreground">
                          Try adjusting your search or filters
                        </span>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>

        {/* High Performance Batching & Pagination Footer Bar */}
        <div data-pagination="" className="flex flex-col sm:flex-row items-center justify-between gap-3 border-t p-3.5 bg-muted/20 text-xs text-muted-foreground">
          <div className="flex items-center gap-3">
            {isLoading ? (
              <span className="inline-flex items-center gap-2 text-xs font-medium text-primary">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading records...
              </span>
            ) : (
              <span>
                Showing{" "}
                <b className="text-foreground font-semibold">
                  {displayedRows.length === 0 ? 0 : pageSize === -1 ? 1 : (validCurrentPage - 1) * pageSize + 1}
                </b>{" "}
                to{" "}
                <b className="text-foreground font-semibold">
                  {pageSize === -1 ? totalRecords : Math.min(validCurrentPage * pageSize, totalRecords)}
                </b>{" "}
                of <b className="text-foreground font-semibold">{totalRecords.toLocaleString()}</b> filtered ({records.length.toLocaleString()} total)
              </span>
            )}

            <div className="flex items-center gap-1.5 ml-2">
              <span className="text-muted-foreground font-medium hidden md:inline">Rows per page:</span>
              <Select
                value={String(pageSize)}
                onValueChange={(val) => {
                  setPageSize(Number(val));
                  setCurrentPage(1);
                }}
                disabled={isLoading}
              >
                <SelectTrigger className="h-7 w-20 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="25">25</SelectItem>
                  <SelectItem value="50">50</SelectItem>
                  <SelectItem value="100">100</SelectItem>
                  <SelectItem value="250">250</SelectItem>
                  <SelectItem value="500">500</SelectItem>
                  <SelectItem value="1000">1000</SelectItem>
                  <SelectItem value="-1">All ({totalRecords})</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Page Navigation Controls */}
          {pageSize !== -1 && totalPages > 1 && (
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setCurrentPage(1)}
                disabled={isLoading || validCurrentPage === 1}
                title="First Page"
              >
                «
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs font-medium"
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={isLoading || validCurrentPage === 1}
              >
                Previous
              </Button>

              <span className="px-2 font-medium text-foreground text-xs">
                Page {validCurrentPage} of {totalPages}
              </span>

              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs font-medium"
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                disabled={isLoading || validCurrentPage >= totalPages}
              >
                Next
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setCurrentPage(totalPages)}
                disabled={isLoading || validCurrentPage >= totalPages}
                title="Last Page"
              >
                »
              </Button>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
