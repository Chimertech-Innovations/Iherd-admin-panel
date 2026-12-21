import { doc, runTransaction, type Firestore } from "firebase/firestore";
import { reviewFields, reviewStatus, sameSubmission } from "./cattleReview.ts";

export async function saveCattleReview(
  db: Firestore,
  reviewed: { id: string; status?: unknown; cattleid?: unknown },
  decision: "Approved" | "Rejected",
  reason = "",
) {
  if (decision === "Approved" && reviewed.cattleid === "") {
    throw new Error("This listing has an empty cattle ID. Ask the seller to resubmit it.");
  }
  const listing = doc(db, "cattle-marketplace", reviewed.id);
  await runTransaction(db, async (transaction) => {
    const current = await transaction.get(listing);
    if (
      !current.exists() ||
      !sameSubmission(reviewed, current.data()) ||
      reviewStatus(current.data()) === decision
    ) {
      throw new Error("This listing has already changed. Check its current status.");
    }
    transaction.update(listing, {
      ...reviewFields(decision, reason),
      updatedAt: new Date().toISOString(),
    });
  });
}
