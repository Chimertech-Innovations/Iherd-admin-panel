import { useQuery } from "@tanstack/react-query";
import { getApiBaseUrlSync, isLocalHostname } from "@/lib/apiClient";
import { collection, getDocs, limit as fsLimit, query as fsQuery } from "firebase/firestore";
import { db } from "@/lib/firebase";

const LOCAL_STORAGE_KEY = "iherd_cached_admin_users";

function getEndpoints(): string[] {
  const primary = getApiBaseUrlSync();
  const endpoints: string[] = [];

  if (primary) endpoints.push(primary);

  const isLocal = isLocalHostname();
  if (isLocal) {
    if (!endpoints.includes("http://localhost:5000")) endpoints.push("http://localhost:5000");
    if (!endpoints.includes("http://127.0.0.1:5000")) endpoints.push("http://127.0.0.1:5000");
  }

  if (!isLocal && !endpoints.includes("https://iherdadminpanel.onrender.com")) {
    endpoints.push("https://iherdadminpanel.onrender.com");
  }

  return endpoints.filter(Boolean);
}


function getLocalCachedUsers(): any[] {
  try {
    if (typeof window !== "undefined") {
      const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    }
  } catch (error) {
    console.warn("Could not read cached admin users:", error);
  }
  return [];
}

function saveTopCachedUsers(users: any[]) {
  try {
    if (typeof window !== "undefined" && Array.isArray(users)) {
      // Save top 1,500 lightweight records in localStorage for instant rendering on load
      const light = users.slice(0, 1500).map((u) => ({
        uid: u.uid || u.id,
        id: u.uid || u.id,
        displayName: u.displayName || u.name || "User",
        name: u.name || u.displayName || "User",
        phoneNumber: u.phoneNumber || u.phone || "—",
        phone: u.phoneNumber || u.phone || "—",
        email: u.email || "—",
        role: u.role || (Array.isArray(u.roles) ? u.roles[0] : "User"),
        roles: u.roles || [u.role || "User"],
        village: u.village || "—",
        district: u.district || "—",
        state: u.state || "—",
        location: u.location || "—",
        createdAt: u.createdAt || null,
      }));
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(light));
    }
  } catch (error) {
    console.warn("Could not cache admin users:", error);
  }
}

const PAGE_SIZE = 5000;

async function fetchUserPage(base: string, offset: number, signal: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, offset === 0 ? 35000 : 15000);
  try {
    const response = await fetch(
      `${base}/api/admin/users?limit=${PAGE_SIZE}&offset=${offset}`,
      { signal: controller.signal },
    );
    if (!response.ok) throw new Error(`Account request failed (HTTP ${response.status})`);
    const page = await response.json();
    if (!Array.isArray(page.users) || !Number.isSafeInteger(page.total) ||
        page.users.length !== Math.min(PAGE_SIZE, page.total - offset)) {
      throw new Error("Incomplete account page");
    }
    return page as { users: any[]; total: number };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

async function fetchDirectory(signal: AbortSignal) {
  for (const base of getEndpoints()) {
    try {
      const first = await fetchUserPage(base, 0, signal);
      const offsets: number[] = [];
      for (let offset = PAGE_SIZE; offset < first.total; offset += PAGE_SIZE) offsets.push(offset);
      // Publish one complete list so other observers never cache a partial result as fresh.
      const rest = await Promise.all(offsets.map((offset) => fetchUserPage(base, offset, signal)));
      const users = [first, ...rest].flatMap((page) => page.users);
      if (rest.some((page) => page.total !== first.total) ||
          new Set(users.map((user) => user.uid || user.id)).size !== first.total) {
        throw new Error("Account list changed during pagination");
      }
      saveTopCachedUsers(users);
      return { users, partial: false };
    } catch (error) {
      if (signal.aborted) throw error;
      console.warn("Could not fetch the complete account list:", error);
    }
  }

  // Fallback Step: Direct Firestore client query if backend is unavailable
  try {
    const snap = await getDocs(fsQuery(collection(db, "users"), fsLimit(2000)));
    if (snap && snap.docs.length > 0) {
      const fsUsers = snap.docs.map((d) => {
        const u = d.data();
        return {
          uid: d.id,
          id: d.id,
          displayName: u.fullName || u.displayName || u.name || "User",
          name: u.fullName || u.name || u.displayName || "User",
          phoneNumber: u.phoneNumber || u.phone || "—",
          email: u.email || "—",
          role: u.role || (Array.isArray(u.roles) ? u.roles[0] : "User"),
          roles: u.roles || [u.role || "User"],
          village: u.village || "—",
          district: u.district || "—",
          state: u.state || "—",
          location: u.location || "—",
          createdAt: u.createdAt || null,
        };
      });
      return { users: fsUsers, partial: true };
    }
  } catch (fsErr) {
    console.warn("Direct Firestore fallback note:", fsErr);
  }

  throw new Error("Could not load admin users from the backend or Firestore.");
}

const emptyUsers: any[] = [];

export function useAdminUsers() {
  const query = useQuery<{ users: any[]; partial: boolean }>({
    queryKey: ["adminUsers"],
    queryFn: ({ signal }) => fetchDirectory(signal),
    // The browser only stores a preview. It must never suppress a full fetch.
    placeholderData: () => {
      const users = getLocalCachedUsers();
      return users.length ? { users, partial: true } : undefined;
    },
    staleTime: (query) => query.state.data?.partial ? 0 : 30_000,
    gcTime: 1800_000,
    refetchOnWindowFocus: true,
    refetchOnMount: true,
    refetchOnReconnect: true,
    retry: 1,
  });

  return {
    ...query,
    data: query.data?.users ?? emptyUsers,
    isPartial: query.data?.partial ?? false,
  };
}
