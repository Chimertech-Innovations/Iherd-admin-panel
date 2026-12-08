import { useQuery } from "@tanstack/react-query";
import { listAdminSystemNotifications } from "@/lib/pushNotificationApi";

export function useAdminSystemNotifications() {
  return useQuery({
    queryKey: ["admin-system-notifications"],
    queryFn: listAdminSystemNotifications,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}
