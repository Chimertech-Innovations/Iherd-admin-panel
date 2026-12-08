import { createFileRoute } from "@tanstack/react-router";
import { MessagingCampaigns } from "@/components/admin/MessagingCampaigns";

export const Route = createFileRoute("/notifications")({
  head: () => ({ meta: [{ title: "Messaging — iHerd Admin" }] }),
  component: MessagingRoute,
});

function MessagingRoute() {
  return <MessagingCampaigns />;
}
