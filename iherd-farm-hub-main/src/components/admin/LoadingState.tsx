import { RefreshCw } from "lucide-react";
import { AlertCircle, LoaderCircle } from "lucide-react";
import { useIsFetching, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { TableCell, TableRow } from "@/components/ui/table";

type FailedQuery = {
  key: QueryKey;
  message: string;
};

export function ActiveQueryStatus() {
  const queryClient = useQueryClient();
  const fetchingCount = useIsFetching();
  const [failedQueries, setFailedQueries] = useState<FailedQuery[]>([]);

  useEffect(() => {
    const queryCache = queryClient.getQueryCache();
    const updateErrors = () => {
      setFailedQueries(
        queryCache
          .getAll()
          .filter((query) => query.isActive() && query.state.status === "error")
          .map((query) => ({
            key: query.queryKey,
            message:
              query.state.error instanceof Error
                ? query.state.error.message
                : "This data request failed.",
          })),
      );
    };

    updateErrors();
    return queryCache.subscribe(updateErrors);
  }, [queryClient]);

  if (!fetchingCount && failedQueries.length === 0) return null;

  const retryFailedQueries = () => {
    void Promise.all(
      failedQueries.map(({ key }) =>
        queryClient.refetchQueries({ queryKey: key, exact: true, type: "active" }),
      ),
    );
  };

  return (
    <div className="mb-4 space-y-2" aria-live="polite">
      {fetchingCount > 0 && (
        <div className="flex items-center gap-2 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-primary">
          <LoaderCircle className="h-4 w-4 animate-spin" />
          {failedQueries.length > 0
            ? `Retrying or refreshing ${fetchingCount} data request${fetchingCount === 1 ? "" : "s"}…`
            : `Loading ${fetchingCount} data request${fetchingCount === 1 ? "" : "s"}…`}
        </div>
      )}
      {failedQueries.length > 0 && (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
            <div className="min-w-0">
              <p className="font-semibold text-destructive">
                {failedQueries.length === 1
                  ? "Some data could not be loaded."
                  : `${failedQueries.length} data requests could not be loaded.`}
              </p>
              <p className="mt-0.5 break-words text-xs text-muted-foreground">
                {failedQueries[0].message}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={retryFailedQueries}
            disabled={fetchingCount > 0}
            className="shrink-0"
          >
            <RefreshCw className="mr-2 h-3.5 w-3.5" />
            Retry failed requests
          </Button>
        </div>
      )}
    </div>
  );
}

export function TableLoadingRows({
  columnCount,
  rowCount = 5,
}: {
  columnCount: number;
  rowCount?: number;
}) {
  return (
    <>
      {Array.from({ length: rowCount }, (_, row) => (
        <TableRow key={row} aria-hidden="true">
          {Array.from({ length: columnCount }, (_, column) => (
            <TableCell key={column}>
              <Skeleton className="h-4 w-full max-w-40" />
            </TableCell>
          ))}
        </TableRow>
      ))}
      <TableRow className="sr-only">
        <TableCell colSpan={columnCount}>Loading records...</TableCell>
      </TableRow>
    </>
  );
}

export function DataLoadError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const message =
    error instanceof Error && error.message
      ? error.message
      : "We couldn't load this data. Please try again.";

  return (
    <div className="flex flex-col items-center justify-center gap-3">
      <p className="text-sm font-semibold text-destructive">Unable to load records</p>
      <p className="max-w-md text-xs text-muted-foreground">{message}</p>
      {onRetry && (
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw className="mr-2 h-3.5 w-3.5" />
          Try again
        </Button>
      )}
    </div>
  );
}
