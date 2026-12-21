export type ReviewStatus = "Pending" | "Approved" | "Rejected";

export function reviewStatus(listing: { status?: unknown; cattleid?: unknown }): ReviewStatus {
  const status = typeof listing.status === "string" ? listing.status.trim().toLowerCase() : "";
  if (status === "approved" && listing.cattleid !== "") return "Approved";
  return status === "rejected" ? "Rejected" : "Pending";
}

export function reviewFields(status: ReviewStatus, reason = "") {
  return {
    status: status.toLowerCase(),
    rejectionReason: status === "Rejected" ? reason.trim() : "",
  };
}

// The app can edit a pending ad without changing status or updatedAt.
// Compare the reviewed values, ignoring Firestore map order and the injected document ID.
export function sameSubmission(a: Record<string, unknown>, b: Record<string, unknown>) {
  function serialize({ id: _id, ...values }: Record<string, unknown>) {
    return JSON.stringify(values, (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    );
  }
  return serialize(a) === serialize(b);
}
