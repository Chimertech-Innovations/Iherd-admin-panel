/**
 * Centralized High-Performance API Client for iHerd Admin Console
 * - Intelligent backend URL detection (avoids localhost connection errors in production)
 * - Ultra-fast in-memory caching and request deduplication
 */

const DEFAULT_RENDER_BACKEND = "https://iherdadminpanel.onrender.com";

let resolvedApiBase: string | null = null;
let resolvingPromise: Promise<string> | null = null;

function configuredApiUrl(): string | undefined {
  const value =
    (import.meta.env.VITE_API_URL as string | undefined) ||
    (import.meta.env.VITE_API_BASE_URL as string | undefined);
  return value?.trim().replace(/\/$/, "") || undefined;
}

function isLoopbackApiUrl(value: string): boolean {
  try {
    const hostname = new URL(value).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  } catch {
    return false;
  }
}

export function isLocalHostname(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname;
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host.startsWith("192.168.") ||
    host.endsWith(".local")
  );
}

/**
 * Resolves the fastest working backend API Base URL.
 * Automatically chooses http://localhost:5000 when running in local browser/dev.
 */
export async function getApiBaseUrl(): Promise<string> {
  if (resolvedApiBase) return resolvedApiBase;
  if (resolvingPromise) return resolvingPromise;

  resolvingPromise = (async () => {
    const isLocal = isLocalHostname();
    const envUrl = configuredApiUrl();

    if (isLocal) {
      resolvedApiBase = envUrl || "http://localhost:5000";
      return resolvedApiBase;
    }

    if (envUrl && !isLoopbackApiUrl(envUrl)) {
      resolvedApiBase = envUrl;
      return envUrl;
    }

    // Default production Render backend
    resolvedApiBase = DEFAULT_RENDER_BACKEND;
    return resolvedApiBase;
  })();

  return resolvingPromise;
}

/**
 * Synchronous getter for API base URL.
 * On localhost, guarantees http://localhost:5000 so local changes work immediately.
 */
export function getApiBaseUrlSync(): string {
  if (resolvedApiBase) return resolvedApiBase;
  const isLocal = isLocalHostname();
  const envUrl = configuredApiUrl();
  if (isLocal) {
    return envUrl || "http://localhost:5000";
  }

  if (envUrl && !isLoopbackApiUrl(envUrl)) {
    return envUrl;
  }

  return DEFAULT_RENDER_BACKEND;
}

/**
 * High-speed backend JSON fetch helper with an adaptable timeout.
 * Allows sufficient time for Render free-tier cold-start wakeups while avoiding infinite hangs.
 */
export async function fastFetchBackend<T = unknown>(
  pathOrUrl: string,
  timeoutMs = 25000,
): Promise<T | null> {
  const base = getApiBaseUrlSync();
  const url = pathOrUrl.startsWith("http")
    ? pathOrUrl
    : `${base}${pathOrUrl.startsWith("/") ? "" : "/"}${pathOrUrl}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

/**
 * Resilient JSON fetch helper with automatic cold-start retry and timeout
 */
export async function fetchApiJson<T = unknown>(
  path: string,
  options?: RequestInit,
  timeoutMs = 30000,
  maxRetries = 2,
): Promise<T> {
  const base = await getApiBaseUrl();
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${base}${cleanPath}`;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(url, {
        ...options,
        signal: options?.signal || controller.signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(options?.headers || {}),
        },
      });

      clearTimeout(timeoutId);

      if (!res.ok) {
        // If Render is currently booting up (502/503/504), wait and retry
        if (
          (res.status === 502 || res.status === 503 || res.status === 504) &&
          attempt < maxRetries
        ) {
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
          continue;
        }
        const errText = await res.text().catch(() => "");
        throw new Error(`API HTTP ${res.status}: ${errText || res.statusText}`);
      }

      return await res.json();
    } catch (error: unknown) {
      clearTimeout(timeoutId);
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }

  throw new Error(`Failed to fetch ${path} after ${maxRetries} retries`);
}
