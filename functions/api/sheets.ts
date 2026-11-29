const PAGE_SIZE = 30000;
const DYNAMIC_SHEET_CACHE_TTL_MS = 5 * 60 * 1000;
const MASTER_SHEET_CACHE_TTL_MS = 30 * 60 * 1000;
const STALE_GRACE_MS = 60 * 60 * 1000;
const UPSTREAM_MIN_GAP_MS = 450;
const DEFAULT_429_COOLDOWN_MS = 30 * 1000;
const EDGE_CACHE_MAX_AGE_SEC = 3600;

interface PagesSheetCacheEntry {
  csvText: string;
  recordOffsets: Int32Array | null;
  fetchedAt: number;
  etag: string;
}

const pagesSheetCache = new Map<string, PagesSheetCacheEntry>();
const inFlightPagesFetches = new Map<string, Promise<PagesSheetCacheEntry>>();
let pagesQueueTail: Promise<void> = Promise.resolve();
let pagesLastUpstreamAt = 0;
let pagesRateLimitedUntil = 0;

function makeEtag(fetchedAt: number, length: number): string {
  return `W/"${fetchedAt}-${length}"`;
}

function getPagesRecordOffsets(entry: PagesSheetCacheEntry): Int32Array {
  if (!entry.recordOffsets) {
    entry.recordOffsets = indexCsvRecordOffsets(entry.csvText);
  }
  return entry.recordOffsets;
}

function getCacheTtlForSheet(sheetName?: string | null): number {
  const upper = String(sheetName || "").trim().toUpperCase();
  if (upper === "REGU" || upper === "PETUGAS") {
    return MASTER_SHEET_CACHE_TTL_MS;
  }
  return DYNAMIC_SHEET_CACHE_TTL_MS;
}

function getEdgeCache(): Cache | null {
  try {
    const c = typeof caches !== "undefined" ? (caches as any).default : null;
    return c || null;
  } catch {
    return null;
  }
}

function makeEdgeCacheKey(targetUrl: string): Request {
  return new Request(`https://edge-cache.yandal.internal/sheet?target=${encodeURIComponent(targetUrl)}`, {
    method: "GET",
  });
}

async function readEdgeCache(targetUrl: string): Promise<PagesSheetCacheEntry | null> {
  const cache = getEdgeCache();
  if (!cache) return null;
  try {
    const matched = await cache.match(makeEdgeCacheKey(targetUrl));
    if (!matched) return null;
    const csvText = await matched.text();
    if (!csvText || csvText.trimStart().startsWith("<")) return null;
    const fetchedAtHeader = Number(matched.headers.get("X-Cache-Fetched-At") || "0");
    const fetchedAt = Number.isFinite(fetchedAtHeader) && fetchedAtHeader > 0 ? fetchedAtHeader : Date.now();
    const etag = matched.headers.get("ETag") || makeEtag(fetchedAt, csvText.length);
    const entry: PagesSheetCacheEntry = { csvText, recordOffsets: null, fetchedAt, etag };
    pagesSheetCache.set(targetUrl, entry);
    return entry;
  } catch {
    return null;
  }
}

function writeEdgeCache(targetUrl: string, entry: PagesSheetCacheEntry, context?: any): void {
  const cache = getEdgeCache();
  if (!cache) return;
  try {
    const res = new Response(entry.csvText, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Cache-Control": `public, max-age=${EDGE_CACHE_MAX_AGE_SEC}`,
        "X-Cache-Fetched-At": String(entry.fetchedAt),
        "ETag": entry.etag,
      },
    });
    const putPromise = cache.put(makeEdgeCacheKey(targetUrl), res).catch(() => {});
    if (context && typeof context.waitUntil === "function") {
      context.waitUntil(putPromise);
    }
  } catch {}
}

async function waitForPagesUpstreamSlot(): Promise<void> {
  const prev = pagesQueueTail;
  let release!: () => void;
  pagesQueueTail = new Promise<void>(resolve => {
    release = resolve;
  });
  await prev;
  try {
    const waitMs = Math.max(0, UPSTREAM_MIN_GAP_MS - (Date.now() - pagesLastUpstreamAt));
    if (waitMs > 0) {
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
    pagesLastUpstreamAt = Date.now();
  } finally {
    release();
  }
}

function hasNonWhitespace(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) > 32) return true;
  }
  return text.slice(start, end).trim().length > 0;
}

function indexCsvRecordOffsets(csvText: string): Int32Array {
  const offsets: number[] = [];
  let start = 0;
  let inQuotes = false;
  const len = csvText.length;
  for (let i = 0; i < len; i++) {
    const ch = csvText.charCodeAt(i);
    if (ch === 34) {
      if (inQuotes && i + 1 < len && csvText.charCodeAt(i + 1) === 34) {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === 10 && !inQuotes) {
      const end = i > start && csvText.charCodeAt(i - 1) === 13 ? i - 1 : i;
      if (hasNonWhitespace(csvText, start, end)) {
        offsets.push(start, end);
      }
      start = i + 1;
    }
  }
  if (start < len) {
    const end = len > start && csvText.charCodeAt(len - 1) === 13 ? len - 1 : len;
    if (hasNonWhitespace(csvText, start, end)) {
      offsets.push(start, end);
    }
  }
  return Int32Array.from(offsets);
}

function buildCsvPageFromOffsets(csvText: string, offsets: Int32Array, page: number, pageSize: number): { body: string; totalPages: number } | null {
  const recordCount = offsets.length >>> 1;
  if (recordCount === 0) return null;
  const dataCount = Math.max(0, recordCount - 1);
  const totalPages = Math.max(1, Math.ceil(dataCount / pageSize));
  const header = csvText.slice(offsets[0], offsets[1]);
  if (page >= totalPages) {
    return { body: header, totalPages };
  }
  const startIdx = 1 + page * pageSize;
  const endIdx = Math.min(recordCount, startIdx + pageSize);
  const parts: string[] = [header];
  for (let idx = startIdx; idx < endIdx; idx++) {
    parts.push(csvText.slice(offsets[idx * 2], offsets[idx * 2 + 1]));
  }
  return { body: parts.join("\n"), totalPages };
}

class PagesUpstreamError extends Error {
  status: number;
  retryAfterSec?: number;
  constructor(message: string, status: number, retryAfterSec?: number) {
    super(message);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

async function fetchPagesSheet(targetUrl: string): Promise<PagesSheetCacheEntry> {
  await waitForPagesUpstreamSlot();

  if (Date.now() < pagesRateLimitedUntil) {
    const waitSec = Math.ceil((pagesRateLimitedUntil - Date.now()) / 1000);
    throw new PagesUpstreamError(`Rate limit cooldown active (${waitSec}s remaining)`, 429, waitSec);
  }

  const controller = new AbortController();
  let headerTimer: ReturnType<typeof setTimeout> | null = null;
  let bodyTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    headerTimer = setTimeout(() => controller.abort(), 12000);
    const response = await fetch(targetUrl, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      }
    });
    if (headerTimer) {
      clearTimeout(headerTimer);
      headerTimer = null;
    }

    if (!response.ok) {
      if (response.status === 429) {
        const retryAfterRaw = response.headers.get("retry-after");
        const parsedRetry = retryAfterRaw ? parseInt(retryAfterRaw, 10) : NaN;
        const cooldownMs = !isNaN(parsedRetry) && parsedRetry > 0
          ? Math.min(Math.max(parsedRetry * 1000, 15000), 60000)
          : DEFAULT_429_COOLDOWN_MS;
        pagesRateLimitedUntil = Date.now() + cooldownMs;
        throw new PagesUpstreamError("HTTP status 429", 429, Math.ceil(cooldownMs / 1000));
      }
      throw new PagesUpstreamError(`Backend fetch failed with HTTP ${response.status}`, response.status);
    }

    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    bodyTimer = setTimeout(() => controller.abort(), 65000);
    const csvText = await response.text();
    if (bodyTimer) {
      clearTimeout(bodyTimer);
      bodyTimer = null;
    }
    if (contentType.includes("text/html") || csvText.trimStart().startsWith("<!DOCTYPE html") || csvText.trimStart().startsWith("<html")) {
      throw new Error("Upstream returned HTML instead of CSV");
    }

    const fetchedAt = Date.now();
    return {
      csvText,
      recordOffsets: null,
      fetchedAt,
      etag: makeEtag(fetchedAt, csvText.length),
    };
  } catch (err: any) {
    if (err?.name === "AbortError" || controller.signal.aborted) {
      throw new PagesUpstreamError("Upstream Google Sheets request timed out", 504);
    }
    throw err;
  } finally {
    if (headerTimer) clearTimeout(headerTimer);
    if (bodyTimer) clearTimeout(bodyTimer);
  }
}

export const onRequest = async (context: any): Promise<Response> => {
  const url = new URL(context.request.url);
  const sheetName = url.searchParams.get("sheetName");
  const customUrl = url.searchParams.get("customUrl");
  const paged = url.searchParams.get("paged") === "1";
  const forceRefresh = url.searchParams.get("forceRefresh") === "1";
  const page = Math.max(0, parseInt(url.searchParams.get("page") || "0", 10) || 0);

  let targetUrl = "";
  if (customUrl) {
    targetUrl = customUrl;
  } else if (sheetName) {
    const spreadsheetId = "1lMwrFdf-VKmmWWZ_UU_XGkvhUWvH-t16ZL4lSjDbPRU";
    targetUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetName)}`;
  } else {
    return new Response(JSON.stringify({ error: "Missing sheetName or customUrl parameter" }), {
      status: 400,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }

  const buildCsvResponse = (entry: PagesSheetCacheEntry, isStale = false, cacheStatus: "HIT" | "STALE" | "MISS" = isStale ? "STALE" : "HIT") => {
    const etag = paged ? `W/"${entry.fetchedAt}-${entry.csvText.length}-p${page}"` : entry.etag;
    const ifNoneMatch = context.request.headers.get("if-none-match");
    const cacheControl = forceRefresh
      ? "no-store"
      : (isStale ? "no-cache" : "public, max-age=60, stale-while-revalidate=300");
    const baseHeaders: Record<string, string> = {
      "Cache-Control": cacheControl,
      "ETag": etag,
      "Vary": "Accept-Encoding",
      "X-Cache-Status": cacheStatus,
      "X-Sheet-Fetched-At": String(entry.fetchedAt),
      "Access-Control-Expose-Headers": "X-Total-Pages, ETag, X-Sheet-Fetched-At, X-Cache-Status",
      "Access-Control-Allow-Origin": "*",
    };

    if (!forceRefresh && ifNoneMatch && ifNoneMatch === etag) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }

    if (paged) {
      const offsets = getPagesRecordOffsets(entry);
      const pageSlice = buildCsvPageFromOffsets(entry.csvText, offsets, page, PAGE_SIZE);
      if (pageSlice) {
        return new Response(pageSlice.body, {
          headers: {
            ...baseHeaders,
            "Content-Type": "text/csv; charset=utf-8",
            "X-Total-Pages": String(pageSlice.totalPages),
          },
        });
      }
    }
    return new Response(entry.csvText, {
      headers: {
        ...baseHeaders,
        "Content-Type": "text/csv; charset=utf-8",
      },
    });
  };

  const getOrStartPagesFetch = () => {
    let fetchPromise = inFlightPagesFetches.get(targetUrl);
    if (!fetchPromise) {
      fetchPromise = fetchPagesSheet(targetUrl)
        .then((freshEntry) => {
          pagesSheetCache.set(targetUrl, freshEntry);
          writeEdgeCache(targetUrl, freshEntry, context);
          return freshEntry;
        })
        .finally(() => {
          inFlightPagesFetches.delete(targetUrl);
        });
      inFlightPagesFetches.set(targetUrl, fetchPromise);
    }
    return fetchPromise;
  };

  const ttlMs = getCacheTtlForSheet(sheetName);
  const cached = pagesSheetCache.get(targetUrl) || await readEdgeCache(targetUrl);
  const cacheAgeMs = cached ? Date.now() - cached.fetchedAt : Infinity;

  if (!forceRefresh && cached && cacheAgeMs < ttlMs) {
    return buildCsvResponse(cached, false, "HIT");
  }

  if (!forceRefresh && cached && cacheAgeMs < STALE_GRACE_MS) {
    if (Date.now() >= pagesRateLimitedUntil) {
      const bgPromise = getOrStartPagesFetch().catch(() => {});
      if (context && typeof context.waitUntil === "function") {
        context.waitUntil(bgPromise);
      }
    }
    return buildCsvResponse(cached, true, "STALE");
  }

  if (Date.now() < pagesRateLimitedUntil) {
    if (cached) {
      return buildCsvResponse(cached, true, "STALE");
    }
    const retrySec = Math.max(1, Math.ceil((pagesRateLimitedUntil - Date.now()) / 1000));
    return new Response(JSON.stringify({ error: `Google Sheets rate limit active, retry after ${retrySec}s`, retryAfter: retrySec }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(retrySec),
        "Access-Control-Allow-Origin": "*",
      },
    });
  }

  try {
    const freshEntry = await getOrStartPagesFetch();
    return buildCsvResponse(freshEntry, false, "MISS");
  } catch (err: any) {
    if (cached) {
      return buildCsvResponse(cached, true, "STALE");
    }
    const status = err instanceof PagesUpstreamError && (err.status === 429 || err.status === 504) ? err.status : 500;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    };
    if (status === 429) {
      headers["Retry-After"] = String(err.retryAfterSec || 30);
    }
    return new Response(JSON.stringify({ error: err?.message || "Internal server error fetching sheets" }), {
      status,
      headers,
    });
  }
};
