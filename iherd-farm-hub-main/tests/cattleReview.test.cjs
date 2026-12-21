const test = require("node:test");
const assert = require("node:assert/strict");
const { reviewStatus, reviewFields } = require("../src/lib/cattleReview.ts");

test("empty or pending listings stay hidden regardless of legacy flags", () => {
  for (const status of ["", "pending", undefined, null, "unknown"]) {
    assert.equal(reviewStatus({ status, isApproved: true, approvalStatus: "approved" }), "Pending");
  }
  assert.equal(reviewStatus({ status: "approved", isApproved: false }), "Approved");
  assert.equal(reviewStatus({ status: "rejected", isApproved: true }), "Rejected");
});

test("review writes lowercase status, trims optional reasons and clears them on approval", () => {
  for (const reason of ["", "  Missing photos  "]) {
    const rejected = reviewFields("Rejected", reason);
    assert.deepEqual(rejected, { status: "rejected", rejectionReason: reason.trim() });
    assert.equal(reviewStatus(rejected), "Rejected");
    const approved = reviewFields("Approved", reason);
    assert.deepEqual(approved, { status: "approved", rejectionReason: "" });
    assert.equal(reviewStatus(approved), "Approved");
  }
});

test("matches clean-arch normalization and document ID fallback", () => {
  assert.equal(reviewStatus({ status: " Approved " }), "Approved");
  assert.equal(reviewStatus({ status: "REJECTED" }), "Rejected");
  assert.equal(reviewStatus({ status: "approved", cattleid: "" }), "Pending");
  assert.equal(reviewStatus({ status: "approved", cattleid: null }), "Approved");
});
