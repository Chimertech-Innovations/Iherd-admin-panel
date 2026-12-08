import { useQuery } from "@tanstack/react-query";
import { listPushNotifications } from "@/lib/pushNotificationApi";

export function usePushNotificationHistory() {
  return useQuery({
    queryKey: ["push-notifications"],
    queryFn: listPushNotifications,
    staleTime: 30_000,
    refetchInterval: 5_000,
    refetchOnWindowFocus: true,
  });
}
