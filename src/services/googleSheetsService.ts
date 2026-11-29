import Papa from 'papaparse';
import { DashboardData, OfficerPerformance, ULPPerformance, ReguPerformance, CCTVUsage, OverSLAData, RatingData, AnomaliData, OfficerRating, KPRating, ULPRating } from '../types';
import { getAllStoredSheets, putStoredSheet, touchStoredSheetMeta } from './sheetCacheDb';

const WORKER_PARSE_THRESHOLD = 50_000;
const MAX_CSV_WORKERS = 3;
let csvWorkerSeq = 1;
let csvWorkerPoolBroken = false;

interface CsvWorkerSlot {
  worker: Worker;
  active: number;
  pending: Map<number, { resolve: (rows: any[][]) => void; reject: (err: Error) => void }>;
}

const csvWorkerPool: CsvWorkerSlot[] = [];

function createCsvWorkerSlot(): CsvWorkerSlot | null {
  if (csvWorkerPoolBroken || typeof Worker === 'undefined') {
    return null;
  }
  try {
    const worker = new Worker(new URL('./csvWorker.ts', import.meta.url), { type: 'module' });
    const slot: CsvWorkerSlot = {
      worker,
      active: 0,
      pending: new Map(),
    };
    worker.onmessage = (event: MessageEvent<{ id: number; rows?: any[][]; error?: string }>) => {
      const { id, rows, error } = event.data || {};
      const pending = slot.pending.get(id);
      if (!pending) return;
      slot.pending.delete(id);
      slot.active = Math.max(0, slot.active - 1);
      if (error) {
        pending.reject(new Error(error));
      } else {
        pending.resolve(rows || []);
      }
    };
    worker.onerror = (err) => {
      const rejectErr = new Error(err?.message || 'CSV worker crashed');
      slot.pending.forEach(({ reject }) => reject(rejectErr));
      slot.pending.clear();
      slot.active = 0;
      const idx = csvWorkerPool.indexOf(slot);
      if (idx !== -1) csvWorkerPool.splice(idx, 1);
      if (csvWorkerPool.length === 0) {
        csvWorkerPoolBroken = true;
      }
    };
    csvWorkerPool.push(slot);
    return slot;
  } catch {
    csvWorkerPoolBroken = true;
    return null;
  }
}

function getLeastBusyCsvWorker(): CsvWorkerSlot | null {
  if (csvWorkerPoolBroken || typeof Worker === 'undefined') {
    return null;
  }
  const targetPoolSize = Math.min(
    MAX_CSV_WORKERS,
    Math.max(1, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 2)
  );
  if (csvWorkerPool.length < targetPoolSize) {
    const idleExisting = csvWorkerPool.find(s => s.active === 0);
    if (idleExisting) return idleExisting;
    const created = createCsvWorkerSlot();
    if (created) return created;
  }
  if (csvWorkerPool.length === 0) {
    return createCsvWorkerSlot();
  }
  let best = csvWorkerPool[0];
  for (let i = 1; i < csvWorkerPool.length; i++) {
    if (csvWorkerPool[i].active < best.active) {
      best = csvWorkerPool[i];
    }
  }
  return best;
}

async function parseCsvAsync(csvText: string): Promise<any[][]> {
  if (csvText.length >= WORKER_PARSE_THRESHOLD) {
    const slot = getLeastBusyCsvWorker();
    if (slot) {
      try {
        return await new Promise<any[][]>((resolve, reject) => {
          const id = csvWorkerSeq++;
          slot.active++;
          slot.pending.set(id, { resolve, reject });
          slot.worker.postMessage({ id, csvText });
        });
      } catch {
        // Fall back to synchronous PapaParse below
      }
    }
  }

  return new Promise<any[][]>((resolve, reject) => {
    Papa.parse(csvText, {
      header: false,
      delimiter: ',',
      skipEmptyLines: true,
      complete: (results) => resolve(results.data as any[][]),
      error: (err) => reject(err),
    });
  });
}

const cleanUlpMemo = new Map<string, string>();
const checkCctvMemo = new Map<string, boolean>();
const validCctvPairMemo = new Map<string, boolean>();

function fastCheckCctv(val: any): boolean {
  const raw = val == null ? "" : String(val);
  if (!raw || raw === "-") return false;
  const cached = checkCctvMemo.get(raw);
  if (cached !== undefined) return cached;
  const s = raw.toUpperCase();
  const res = (!s || s === "-" || s.includes("TIDAK"))
    ? false
    : (s.includes("CCTV") || s.includes("PAKAI") || s.includes("YA") || s.includes("VIDEO") || s.includes("FOTO") || s.includes("ADA"));
  if (checkCctvMemo.size > 1000) checkCctvMemo.clear();
  checkCctvMemo.set(raw, res);
  return res;
}

interface RowPreindexEntry {
  key: string;
  timestamps: Float64Array;
  flags: Uint8Array; // bit 0: isValidCctvRow, bit 1: hasNameOrRegu, bit 2: isCctv
}

const rowPreindexWeakCache = new WeakMap<any[][], RowPreindexEntry>();
const anomaliInvariantWeakCache = new WeakMap<any[][], { key: string; timestamps: Float64Array; fullAnomCount: number; latestAnomaliDateMs: number }>();

interface CompiledCacheEntry {
  key: string;
  woRows: any[][];
  poRows: any[][];
  anomaliRows: any[][];
  vccRows: any[][] | undefined;
  reguRows: any[][] | undefined;
  petugasRows: any[][] | undefined;
  data: DashboardData;
}
const compiledResultCache: CompiledCacheEntry[] = [];
const MAX_COMPILED_CACHE = 4;

export class GoogleSheetsService {
  private static SPREADSHEET_ID = "1lMwrFdf-VKmmWWZ_UU_XGkvhUWvH-t16ZL4lSjDbPRU";

  // Cache configuration (5-minute memory/IDB cache for transactional sheets, 30-minute for master tables)
  private static CACHE_DURATION_MS = 5 * 60 * 1000;
  private static MASTER_CACHE_DURATION_MS = 30 * 60 * 1000;
  private static woCache: any[][] | null = null;
  private static poCache: any[][] | null = null;
  private static anomaliCache: any[][] | null = null;
  private static vccDataCache: any[][] | null = null;
  private static reguCache: any[][] | null = null;
  private static petugasCache: any[][] | null = null;
  private static sheetEtags = new Map<string, string>();
  private static sheetFetchedAt = new Map<string, number>();
  private static lastCacheFetch: number = 0;
  private static lastMasterCacheFetch: number = 0;
  private static rateLimitCooldownUntil: number = 0;
  private static lastSyncError: string | null = null;
  private static hydratedFromDb = false;
  private static inFlightHydrationPromise: Promise<void> | null = null;
  private static inFlightRefreshPromise: Promise<void> | null = null;
  private static inFlightSheetPromises = new Map<string, Promise<{ rows: any[][]; csvText?: string; etag: string; fetchedAt: number; notModified?: boolean }>>();

  public static async hydrateFromIndexedDb(): Promise<boolean> {
    if (this.hydratedFromDb) {
      return Boolean(this.woCache && this.woCache.length > 1);
    }
    if (this.inFlightHydrationPromise) {
      await this.inFlightHydrationPromise;
      return Boolean(this.woCache && this.woCache.length > 1);
    }

    this.inFlightHydrationPromise = (async () => {
      try {
        const stored = await getAllStoredSheets();
        if (!stored || stored.length === 0) return;

        let minDynamicFetchedAt = Number.POSITIVE_INFINITY;
        let minMasterFetchedAt = Number.POSITIVE_INFINITY;
        let dynamicFound = 0;
        let masterFound = 0;

        const parsedEntries = await Promise.all(
          stored.map(async (item) => {
            if (!item || !item.sheetName) return null;
            let rows: any[][] | null = null;
            if (typeof item.csvText === 'string' && item.csvText.length > 0) {
              rows = await parseCsvAsync(item.csvText);
            } else if (Array.isArray(item.rows) && item.rows.length > 0) {
              rows = item.rows;
            }
            if (!rows || rows.length === 0) return null;
            return { item, rows };
          })
        );

        for (const entry of parsedEntries) {
          if (!entry) continue;
          const { item, rows } = entry;
          const upper = item.sheetName.toUpperCase();
          if (item.etag) this.sheetEtags.set(upper, item.etag);
          if (item.fetchedAt) this.sheetFetchedAt.set(upper, item.fetchedAt);

          if (upper === "WO" && !this.woCache) {
            this.woCache = rows;
            dynamicFound++;
            minDynamicFetchedAt = Math.min(minDynamicFetchedAt, item.fetchedAt || 0);
          } else if (upper === "PO" && !this.poCache) {
            this.poCache = rows;
            dynamicFound++;
            minDynamicFetchedAt = Math.min(minDynamicFetchedAt, item.fetchedAt || 0);
          } else if (upper === "ANOMALI" && !this.anomaliCache) {
            this.anomaliCache = rows;
            dynamicFound++;
            minDynamicFetchedAt = Math.min(minDynamicFetchedAt, item.fetchedAt || 0);
          } else if (upper === "VCC_DATA" && !this.vccDataCache) {
            this.vccDataCache = rows;
            dynamicFound++;
            minDynamicFetchedAt = Math.min(minDynamicFetchedAt, item.fetchedAt || 0);
          } else if (upper === "REGU" && !this.reguCache) {
            this.reguCache = rows;
            masterFound++;
            minMasterFetchedAt = Math.min(minMasterFetchedAt, item.fetchedAt || 0);
          } else if (upper === "PETUGAS" && !this.petugasCache) {
            this.petugasCache = rows;
            masterFound++;
            minMasterFetchedAt = Math.min(minMasterFetchedAt, item.fetchedAt || 0);
          }
        }

        if (dynamicFound >= 4 && minDynamicFetchedAt !== Number.POSITIVE_INFINITY) {
          this.lastCacheFetch = Math.max(this.lastCacheFetch, minDynamicFetchedAt);
        }
        if (masterFound === 2 && minMasterFetchedAt !== Number.POSITIVE_INFINITY) {
          this.lastMasterCacheFetch = Math.max(this.lastMasterCacheFetch, minMasterFetchedAt);
        }
      } catch {
        // Ignore IndexedDB hydration errors cleanly
      } finally {
        this.hydratedFromDb = true;
      }
    })().finally(() => {
      this.inFlightHydrationPromise = null;
    });

    await this.inFlightHydrationPromise;
    return Boolean(this.woCache && this.woCache.length > 1);
  }

  public static hasCachedLiveData(): boolean {
    return Boolean(this.woCache && this.woCache.length > 1);
  }

  public static getLastSyncError(): string | null {
    return this.lastSyncError;
  }

  public static getCachedDataSync(
    startDate: string,
    endDate: string,
    selectedUlp: string
  ): DashboardData | null {
    if (!this.woCache || this.woCache.length <= 1) {
      return null;
    }
    const compiled = this.compileDashboardDataFromRaw(
      this.woCache,
      this.poCache || [],
      this.anomaliCache || [],
      startDate,
      endDate,
      selectedUlp,
      this.vccDataCache || [],
      this.reguCache || [],
      this.petugasCache || []
    );
    if (this.lastCacheFetch > 0) {
      compiled.summary.lastSync = new Date(this.lastCacheFetch).toLocaleString('id-ID');
    }
    return compiled;
  }

  private static async refreshLiveSheetsIfNeeded(options?: { forceRefresh?: boolean }): Promise<void> {
    const forceRefresh = Boolean(options?.forceRefresh);
    if (this.inFlightRefreshPromise && !forceRefresh) {
      return this.inFlightRefreshPromise;
    }
    if (this.inFlightRefreshPromise && forceRefresh) {
      await this.inFlightRefreshPromise.catch(() => undefined);
    }

    const now = Date.now();
    const needsDynamic =
      forceRefresh ||
      !this.woCache ||
      this.woCache.length <= 1 ||
      !this.poCache ||
      this.poCache.length <= 1 ||
      !this.anomaliCache ||
      this.anomaliCache.length <= 1 ||
      !this.vccDataCache ||
      this.vccDataCache.length <= 1 ||
      (now - this.lastCacheFetch > this.CACHE_DURATION_MS);

    const needsMaster =
      forceRefresh ||
      !this.reguCache ||
      this.reguCache.length <= 1 ||
      !this.petugasCache ||
      this.petugasCache.length <= 1 ||
      (now - this.lastMasterCacheFetch > this.MASTER_CACHE_DURATION_MS);

    if (!needsDynamic && !needsMaster) {
      return;
    }

    // If we are in a server-reported 429 cooldown and already have live data (including master sheets), retain it silently
    if (
      !forceRefresh &&
      now < this.rateLimitCooldownUntil &&
      this.woCache &&
      this.woCache.length > 1 &&
      this.reguCache &&
      this.reguCache.length > 1 &&
      this.petugasCache &&
      this.petugasCache.length > 1
    ) {
      return;
    }

    const runRefresh = async () => {
      console.log("Fetching live sheets from Spreadsheet ID: " + this.SPREADSHEET_ID);
      let refreshFailedMessage: string | null = null;

      const safeFetchSheet = async (
        sheetName: string,
        existingCache: any[][] | null,
        required = false
      ): Promise<any[][]> => {
        if (!forceRefresh && Date.now() < this.rateLimitCooldownUntil) {
          if (existingCache && existingCache.length > 1) {
            refreshFailedMessage = refreshFailedMessage || "Rate limit Google Sheets aktif";
            return existingCache;
          }
          if (!required) return [];
        }
        try {
          const upper = sheetName.toUpperCase();
          const result = await this.fetchSheetDataRaw(sheetName, {
            forceRefresh,
            existingEtag: forceRefresh ? undefined : this.sheetEtags.get(upper),
            existingRows: existingCache,
          });
          if (result.etag) this.sheetEtags.set(upper, result.etag);
          if (result.fetchedAt) this.sheetFetchedAt.set(upper, result.fetchedAt);
          if (result.notModified && result.etag) {
            touchStoredSheetMeta(upper, result.etag, Date.now()).catch(() => undefined);
          } else if (!result.notModified && result.rows.length > 0 && result.csvText) {
            putStoredSheet({
              sheetName: upper,
              csvText: result.csvText,
              etag: result.etag,
              fetchedAt: result.fetchedAt || Date.now(),
            }).catch(() => undefined);
          }
          return result.rows;
        } catch (err: any) {
          const msg = err?.message || String(err);
          refreshFailedMessage = refreshFailedMessage || msg;
          if (existingCache && existingCache.length > 1) {
            console.warn(`Failed refreshing ${sheetName} sheet, retaining existing live cache:`, msg);
            return existingCache;
          }
          if (required) throw err;
          console.warn(`Failed fetching ${sheetName} sheet, keeping empty fallback:`, msg);
          return [];
        }
      };

      // Fetch all needed sheets in parallel (proxy paces upstream Google requests & Cloudflare caches per sheet)
      const [rawRegu, rawPetugas, rawWo, rawAnomali, rawPo, rawVcc] = await Promise.all([
        needsMaster ? safeFetchSheet("REGU", this.reguCache) : Promise.resolve(this.reguCache || []),
        needsMaster ? safeFetchSheet("PETUGAS", this.petugasCache) : Promise.resolve(this.petugasCache || []),
        needsDynamic ? safeFetchSheet("WO", this.woCache, true) : Promise.resolve(this.woCache || []),
        needsDynamic ? safeFetchSheet("ANOMALI", this.anomaliCache) : Promise.resolve(this.anomaliCache || []),
        needsDynamic ? safeFetchSheet("PO", this.poCache) : Promise.resolve(this.poCache || []),
        needsDynamic ? safeFetchSheet("VCC_DATA", this.vccDataCache) : Promise.resolve(this.vccDataCache || []),
      ]);

      if (needsMaster) {
        if (rawRegu.length > 1) this.reguCache = rawRegu;
        if (rawPetugas.length > 1) this.petugasCache = rawPetugas;
        if (this.reguCache && this.reguCache.length > 1 && this.petugasCache && this.petugasCache.length > 1) {
          this.lastMasterCacheFetch = Date.now();
        }
      }

      if (needsDynamic && rawWo && rawWo.length > 1) {
        this.woCache = rawWo;
        if (rawPo && rawPo.length > 1) this.poCache = rawPo;
        if (rawAnomali && rawAnomali.length > 1) this.anomaliCache = rawAnomali;
        if (rawVcc && rawVcc.length > 1) this.vccDataCache = rawVcc;
        if (!refreshFailedMessage) {
          this.lastCacheFetch = Date.now();
        }
      }

      this.lastSyncError = refreshFailedMessage;
    };

    this.inFlightRefreshPromise = runRefresh().finally(() => {
      this.inFlightRefreshPromise = null;
    });
    return this.inFlightRefreshPromise;
  }

  /**
   * Fetches data for the dashboard.
   * Prioritizes real Google Sheet values from the spreadsheet ID or custom localStorage links.
   * Never fabricates mock numbers if live fetching fails; retains last known live cache when available.
   */
  public static async fetchData(
    startDate: string,
    endDate: string,
    selectedUlp: string,
    options?: { forceRefresh?: boolean }
  ): Promise<DashboardData> {
    const storedUrlWo = typeof localStorage !== 'undefined' ? localStorage.getItem('google_sheet_url_wo') : null;
    const storedUrlPo = typeof localStorage !== 'undefined' ? localStorage.getItem('google_sheet_url_po') : null;

    if (storedUrlWo || storedUrlPo) {
      try {
        const customData = await this.fetchAndParseRealSheets(storedUrlWo, storedUrlPo, startDate, endDate, selectedUlp);
        this.lastSyncError = null;
        return customData;
      } catch (err: any) {
        this.lastSyncError = err?.message || "Gagal membaca URL Google Sheets kustom.";
        console.warn("Failed fetching from custom localStorage sheets, trying standard live sheets:", err);
      }
    }

    await this.hydrateFromIndexedDb();

    let refreshError: any = null;
    try {
      await this.refreshLiveSheetsIfNeeded(options);
    } catch (err: any) {
      refreshError = err;
      this.lastSyncError = err?.message || "Gagal menyinkronkan Google Sheets.";
      console.warn("Live sheet refresh failed:", this.lastSyncError);
    }

    if (this.woCache && this.woCache.length > 1) {
      const compiled = this.compileDashboardDataFromRaw(
        this.woCache,
        this.poCache || [],
        this.anomaliCache || [],
        startDate,
        endDate,
        selectedUlp,
        this.vccDataCache || [],
        this.reguCache || [],
        this.petugasCache || []
      );
      if (this.lastCacheFetch > 0) {
        compiled.summary.lastSync = new Date(this.lastCacheFetch).toLocaleString('id-ID');
      }
      if (refreshError && !this.lastSyncError) {
        this.lastSyncError = refreshError?.message || "Sinkronisasi gagal.";
      }
      return compiled;
    }

    throw refreshError || new Error("Gagal mengambil data Google Sheets dan belum ada cache lokal yang tersedia.");
  }

  /**
   * Fetches raw sheet CSV via server proxy (unpaged for max throughput, with ETag 304 support & Web Worker parsing)
   */
  private static async fetchSheetCsvUnpaged(
    url: string,
    existingEtag?: string,
    existingRows?: any[][] | null,
    forceRefresh = false
  ): Promise<{ rows: any[][]; csvText?: string; etag: string; fetchedAt: number; notModified: boolean }> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 90000);
    try {
      const headers: Record<string, string> = {};
      if (!forceRefresh && existingEtag && existingRows && existingRows.length > 1) {
        headers["If-None-Match"] = existingEtag;
      }

      const response = await fetch(url, {
        signal: controller.signal,
        headers,
        cache: forceRefresh ? "no-store" : "default",
      });
      const fetchedAtHeader = response.headers.get("X-Sheet-Fetched-At");
      const fetchedAt = fetchedAtHeader ? (parseInt(fetchedAtHeader, 10) || Date.now()) : Date.now();
      const etag = response.headers.get("ETag") || existingEtag || "";

      if (response.status === 304 && existingRows && existingRows.length > 1) {
        return { rows: existingRows, etag, fetchedAt, notModified: true };
      }

      if (!response.ok) {
        if (response.status === 429) {
          const retryAfterRaw = response.headers.get("Retry-After");
          const retrySec = retryAfterRaw ? parseInt(retryAfterRaw, 10) : 30;
          const cooldownMs = (!isNaN(retrySec) && retrySec > 0 ? retrySec : 30) * 1000;
          this.rateLimitCooldownUntil = Math.max(this.rateLimitCooldownUntil, Date.now() + cooldownMs);
        }
        const err: any = new Error(`Google Sheet fetch via proxy failed with status ${response.status}`);
        err.status = response.status;
        throw err;
      }

      const csvText = await response.text();
      if (!csvText || csvText.charCodeAt(0) === 0x1f || csvText.startsWith("\uFFFD") || csvText.trimStart().startsWith("<!DOCTYPE html") || csvText.trimStart().startsWith("<html")) {
        throw new Error("Received invalid or binary response instead of CSV");
      }

      const rows = await parseCsvAsync(csvText);
      return { rows, csvText, etag, fetchedAt, notModified: false };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private static async fetchSheetCsvPagedFallback(
    sheetName: string,
    forceRefresh = false
  ): Promise<{ rows: any[][]; csvText?: string; etag: string; fetchedAt: number; notModified: boolean }> {
    const base = `/api/sheets?sheetName=${encodeURIComponent(sheetName)}&paged=1${forceRefresh ? '&forceRefresh=1' : ''}`;
    const firstController = new AbortController();
    const firstTimeout = setTimeout(() => firstController.abort(), 90000);
    let firstPageText = "";
    let totalPages = 1;
    let fetchedAt = Date.now();

    try {
      const res0 = await fetch(`${base}&page=0`, {
        signal: firstController.signal,
        cache: forceRefresh ? "no-store" : "default",
      });
      if (!res0.ok) {
        const err: any = new Error(`Google Sheet paged fetch failed with status ${res0.status}`);
        err.status = res0.status;
        throw err;
      }
      const fetchedAtHeader = res0.headers.get("X-Sheet-Fetched-At");
      if (fetchedAtHeader) fetchedAt = parseInt(fetchedAtHeader, 10) || fetchedAt;
      totalPages = Math.max(1, parseInt(res0.headers.get("X-Total-Pages") || "1", 10) || 1);
      firstPageText = await res0.text();
    } finally {
      clearTimeout(firstTimeout);
    }

    if (!firstPageText || firstPageText.charCodeAt(0) === 0x1f || firstPageText.startsWith("\uFFFD") || firstPageText.trimStart().startsWith("<")) {
      throw new Error("Received invalid or binary response instead of CSV");
    }

    if (totalPages === 1) {
      const rows = await parseCsvAsync(firstPageText);
      return { rows, csvText: firstPageText, etag: "", fetchedAt, notModified: false };
    }

    const pageTexts = await Promise.all(
      Array.from({ length: totalPages - 1 }, async (_, idx) => {
        const pageNum = idx + 1;
        const c = new AbortController();
        const t = setTimeout(() => c.abort(), 90000);
        try {
          const r = await fetch(`${base}&page=${pageNum}`, {
            signal: c.signal,
            cache: forceRefresh ? "no-store" : "default",
          });
          if (!r.ok) {
            const err: any = new Error(`Google Sheet page ${pageNum} failed with status ${r.status}`);
            err.status = r.status;
            throw err;
          }
          return await r.text();
        } finally {
          clearTimeout(t);
        }
      })
    );

    const parsedPages = await Promise.all([
      parseCsvAsync(firstPageText),
      ...pageTexts.map((txt) => parseCsvAsync(txt)),
    ]);

    const combinedRows: any[][] = [];
    if (parsedPages[0] && parsedPages[0].length > 0) {
      combinedRows.push(...parsedPages[0]);
    }
    for (let p = 1; p < parsedPages.length; p++) {
      const pageRows = parsedPages[p];
      if (pageRows && pageRows.length > 1) {
        combinedRows.push(...pageRows.slice(1));
      }
    }

    return { rows: combinedRows, etag: "", fetchedAt, notModified: false };
  }

  private static async fetchSheetDataRaw(
    sheetName: string,
    options?: { forceRefresh?: boolean; existingEtag?: string; existingRows?: any[][] | null }
  ): Promise<{ rows: any[][]; csvText?: string; etag: string; fetchedAt: number; notModified?: boolean }> {
    const forceRefresh = Boolean(options?.forceRefresh);
    const cacheKey = `${sheetName}:${forceRefresh ? 'force' : 'normal'}`;
    const existing = this.inFlightSheetPromises.get(cacheKey);
    if (existing) return existing;

    const task = (async () => {
      const url = `/api/sheets?sheetName=${encodeURIComponent(sheetName)}${forceRefresh ? '&forceRefresh=1' : ''}`;
      let lastError: any = null;

      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          return await this.fetchSheetCsvUnpaged(url, options?.existingEtag, options?.existingRows, forceRefresh);
        } catch (err: any) {
          lastError = err instanceof Error ? err : new Error(String(err));
          // Never immediately retry a 429 rate-limit, 504 upstream timeout, or client abort
          if (err?.status === 429 || err?.status === 504 || err?.name === 'AbortError') {
            throw lastError;
          }
          // If unpaged failed (e.g. >32MB Cloud Run proxy limit on PO), fall back to parallel paged chunks immediately
          if (attempt === 1) {
            try {
              return await this.fetchSheetCsvPagedFallback(sheetName, forceRefresh);
            } catch (pagedErr: any) {
              lastError = pagedErr instanceof Error ? pagedErr : lastError;
              await new Promise(resolve => setTimeout(resolve, 1200));
            }
          }
        }
      }

      throw lastError || new Error("Google Sheet fetch via proxy failed");
    })().finally(() => {
      this.inFlightSheetPromises.delete(cacheKey);
    });

    this.inFlightSheetPromises.set(cacheKey, task);
    return task;
  }

  /**
   * Helper to clean up and unify ULP Names (memoized)
   */
  public static cleanUlpName(ulp: string): string {
    const key = String(ulp || "");
    const cached = cleanUlpMemo.get(key);
    if (cached !== undefined) return cached;

    const u = key.toUpperCase()
      .replace(/^POSKO ULP\s+/i, "")
      .replace(/^ULP\s+/i, "")
      .replace(/^POSKO\s+/i, "")
      .trim();
    let result = u || "LAIN-LAIN";
    if (u.includes("PADANG") && u.includes("PANJANG")) result = "PADANG PANJANG";
    else if (u.includes("KOTO") && u.includes("TUO")) result = "KOTO TUO";
    else if (u.includes("LUBUK") && u.includes("SIKAPING")) result = "LUBUK SIKAPING";
    else if (u.includes("LUBUK") && u.includes("BASUNG")) result = "LUBUK BASUNG";
    else if (u.includes("SIMPANG") && u.includes("EMPAT")) result = "SIMPANG EMPAT";

    if (cleanUlpMemo.size > 2000) {
      cleanUlpMemo.clear();
    }
    cleanUlpMemo.set(key, result);
    return result;
  }

  /**
   * Safe and precise resolver to map ULP to Nama Regu according to user requested criteria
   */
  public static getMappedRegu(ulp: string): string | null {
    const u = String(ulp || "").toUpperCase()
      .replace(/^POSKO ULP\s+/i, "")
      .replace(/^ULP\s+/i, "")
      .replace(/^POSKO\s+/i, "")
      .trim();

    if (u === "BUKITTINGGI" || u === "BUKITTIINGGI") return "Bukittinggi";
    if (u === "PADANG PANJANG") return "padangpanjang";
    if (u === "LUBUK SIKAPING") return "Lubuk Sikaping";
    if (u === "LUBUK BASUNG") return "Lubuk Basung";
    if (u === "SIMPANG EMPAT") return "Simpang Empat";
    if (u === "BASO") return "Baso";
    if (u === "KOTO TUO" || u === "KOTOTUO") return "KOTOTUO";

    // Substring fallback checks for resilience
    if (u.includes("BUKITTINGGI") || u.includes("BUKITTIINGGI")) return "Bukittinggi";
    if (u.includes("PADANG") && u.includes("PANJANG")) return "padangpanjang";
    if (u.includes("LUBUK") && u.includes("SIKAPING")) return "Lubuk Sikaping";
    if (u.includes("LUBUK") && u.includes("BASUNG")) return "Lubuk Basung";
    if (u.includes("SIMPANG") && u.includes("EMPAT")) return "Simpang Empat";
    if (u.includes("BASO")) return "Baso";
    if (u.includes("KOTO") && u.includes("TUO")) return "KOTOTUO";

    return null;
  }

  /**
   * Validates if a row has matched POSKO and Nama Regu combinations exactly as requested by user
   */
  public static isValidCctvRow(posko: string, regu: string): boolean {
    const pRaw = posko == null ? "" : String(posko);
    const rRaw = regu == null ? "" : String(regu);
    const memoKey = `${pRaw}\0${rRaw}`;
    const memoHit = validCctvPairMemo.get(memoKey);
    if (memoHit !== undefined) return memoHit;

    const p = pRaw.toUpperCase().trim();
    const r = rRaw.toUpperCase().trim();

    let result = false;
    // Direct exact matches of requested criteria (case-insensitive)
    if (
      (p === "POSKO ULP BUKITTINGGI" && r === "BUKITTINGGI") ||
      (p === "POSKO ULP PADANG PANJANG" && r === "PADANGPANJANG") ||
      (p === "POSKO ULP LUBUK SIKAPING" && r === "LUBUK SIKAPING") ||
      (p === "POSKO ULP LUBUK BASUNG" && r === "LUBUK BASUNG") ||
      (p === "POSKO ULP SIMPANG EMPAT" && r === "SIMPANG EMPAT") ||
      (p === "POSKO ULP BASO" && r === "BASO") ||
      (p === "POSKO ULP KOTO TUO" && r === "KOTOTUO")
    ) {
      result = true;
    } else {
      // Normalization fallback for slight spelling variants
      const pClean = p.replace(/^POSKO\s+ULP\s+/i, "").replace(/^ULP\s+/i, "").replace(/^POSKO\s+/i, "").trim();
      const rClean = r.replace(/\s+/g, "");

      const allowedPairs: { [key: string]: string } = {
        "BUKITTINGGI": "BUKITTINGGI",
        "BUKITTIINGGI": "BUKITTINGGI",
        "PADANG PANJANG": "PADANGPANJANG",
        "LUBUK SIKAPING": "LUBUKSIKAPING",
        "LUBUK BASUNG": "LUBUKBASUNG",
        "SIMPANG EMPAT": "SIMPANGEMPAT",
        "BASO": "BASO",
        "KOTO TUO": "KOTOTUO",
        "KOTOTUO": "KOTOTUO"
      };

      const targetRegu = allowedPairs[pClean];
      if (targetRegu) {
        result = rClean === targetRegu;
      } else if (pClean && rClean && pClean.replace(/\s+/g, "") === rClean) {
        result = true;
      }
    }

    if (validCctvPairMemo.size > 1000) validCctvPairMemo.clear();
    validCctvPairMemo.set(memoKey, result);
    return result;
  }

  /**
   * Safe and resilient RFC-4180 CSV / Date parser for spreadsheet records
   */
  private static parseDate(val: string): Date | null {
    if (!val) return null;
    const str = String(val).trim();
    if (!str) return null;

    // Direct DD/MM/YYYY or MM/DD/YYYY regex matching, supporting both colons and dots for times
    const matchSlash = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(\s+(\d{1,2})[:\.](\d{1,2})([:\.](\d{1,2}))?)?/);
    if (matchSlash) {
      const p1 = parseInt(matchSlash[1], 10);
      const p2 = parseInt(matchSlash[2], 10);
      const year = parseInt(matchSlash[3], 10);
      const hours = matchSlash[5] ? parseInt(matchSlash[5], 10) : 0;
      const minutes = matchSlash[6] ? parseInt(matchSlash[6], 10) : 0;
      const seconds = matchSlash[8] ? parseInt(matchSlash[8], 10) : 0;

      let day = p1;
      let month = p2 - 1; // 0-indexed in JS Date

      if (p1 > 12) {
        // Definitely DD/MM/YYYY
        day = p1;
        month = p2 - 1;
      } else if (p2 > 12) {
        // Definitely MM/DD/YYYY
        day = p2;
        month = p1 - 1;
      } else {
        // Both <= 12. Standard spreadsheet in Indonesia is DD/MM/YYYY.
        // Therefore, we treat p1 as Day and p2 as Month.
        day = p1;
        month = p2 - 1;
      }

      return new Date(year, month, day, hours, minutes, seconds);
    }
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d;
  }

  /**
   * Helper to format Date to Indonesian numeric DD/MM/YYYY HH:MM
   */
  private static formatDateIndo(date: Date | null): string {
    if (!date) return "-";
    const pad = (n: number) => String(n).padStart(2, '0');
    const day = pad(date.getDate());
    const month = pad(date.getMonth() + 1);
    const year = date.getFullYear();
    const hours = pad(date.getHours());
    const minutes = pad(date.getMinutes());
    return `${day}/${month}/${year} ${hours}:${minutes}`;
  }

  /**
   * Compiles complete dashboard metrics from real spreadsheet rows
   */
  private static compileDashboardDataFromRaw(
    woRows: any[][],
    poRows: any[][],
    anomaliRows: any[][],
    startDateStr: string,
    endDateStr: string,
    selectedUlp: string,
    vccRows?: any[][],
    reguRows?: any[][],
    petugasRows?: any[][]
  ): DashboardData {
    const cacheKey = `${startDateStr}|${endDateStr}|${selectedUlp}`;
    for (let i = 0; i < compiledResultCache.length; i++) {
      const c = compiledResultCache[i];
      if (
        c.key === cacheKey &&
        c.woRows === woRows &&
        c.poRows === poRows &&
        c.anomaliRows === anomaliRows &&
        c.vccRows === vccRows &&
        c.reguRows === reguRows &&
        c.petugasRows === petugasRows
      ) {
        return c.data;
      }
    }

    const woHeaders = woRows[0] || [];
    const findIndex = (headers: string[], targets: string[], fallback: number) => {
      if (!headers || headers.length === 0) return fallback;
      const lowerHeaders = headers.map(h => String(h || "").replace(/^\uFEFF/, "").trim().toLowerCase());
      for (let tIdx = 0; tIdx < targets.length; tIdx++) {
        const targetLower = targets[tIdx].toLowerCase();
        const idx = lowerHeaders.indexOf(targetLower);
        if (idx !== -1) return idx;
      }
      return fallback;
    };

    // Build REGU (id -> name) and PETUGAS (name -> reguId -> REGU.name) lookup maps
    const reguHeaders = (reguRows && reguRows[0]) || [];
    const reguIdIdx = findIndex(reguHeaders, ["id", "reguid"], 0);
    const reguNameIdx = findIndex(reguHeaders, ["name", "nama", "regu"], 1);
    const reguIdToNameMap = new Map<string, string>();
    const reguNormToNameMap = new Map<string, string>();
    if (reguRows && reguRows.length > 1) {
      for (let i = 1; i < reguRows.length; i++) {
        const r = reguRows[i];
        if (!r) continue;
        const id = String(r[reguIdIdx] || "").trim().toUpperCase();
        const nm = String(r[reguNameIdx] || "").replace(/\s+/g, " ").trim().toUpperCase();
        if (id && nm) {
          reguIdToNameMap.set(id, nm);
          reguNormToNameMap.set(nm.replace(/[^A-Z0-9]/g, ""), nm);
        }
      }
    }

    const petugasHeaders = (petugasRows && petugasRows[0]) || [];
    const petNameIdx = findIndex(petugasHeaders, ["name", "nama", "nama petugas"], 1);
    const petReguIdIdx = findIndex(petugasHeaders, ["reguid", "regu_id", "regu"], 3);
    const petugasToReguMap = new Map<string, string>();
    const petugasCompactToReguMap = new Map<string, string>();
    const petugasAlphaNumToReguMap = new Map<string, string>();
    if (petugasRows && petugasRows.length > 1) {
      for (let i = 1; i < petugasRows.length; i++) {
        const r = petugasRows[i];
        if (!r) continue;
        const pName = String(r[petNameIdx] || "").replace(/\s+/g, " ").trim().toUpperCase();
        const rId = String(r[petReguIdIdx] || "").trim().toUpperCase();
        if (pName && rId) {
          const resolvedRegu = reguIdToNameMap.get(rId) || reguNormToNameMap.get(rId.replace(/[^A-Z0-9]/g, ""));
          if (resolvedRegu) {
            petugasToReguMap.set(pName, resolvedRegu);
            petugasCompactToReguMap.set(pName.replace(/\s+/g, ""), resolvedRegu);
            petugasAlphaNumToReguMap.set(pName.replace(/[^A-Z0-9]/g, ""), resolvedRegu);
          }
        }
      }
    }

    const officerReguMemo = new Map<string, string>();
    const resolveOfficerFromPetugas = (officerName: string): string => {
      const norm = String(officerName || "").replace(/\s+/g, " ").trim().toUpperCase();
      if (!norm) return "-";
      const direct = petugasToReguMap.get(norm);
      if (direct) return direct;
      const compact = petugasCompactToReguMap.get(norm.replace(/\s+/g, ""));
      if (compact) return compact;
      const alphaNum = petugasAlphaNumToReguMap.get(norm.replace(/[^A-Z0-9]/g, ""));
      if (alphaNum) return alphaNum;
      return "-";
    };

    const resolveOfficerRegu = (officerName: string, rowReguRaw?: any): string => {
      const reguRawStr = rowReguRaw == null ? "" : String(rowReguRaw);
      const memoKey = `${officerName}\0${reguRawStr}`;
      const hit = officerReguMemo.get(memoKey);
      if (hit !== undefined) return hit;

      const clean = reguRawStr.replace(/\s+/g, " ").trim().toUpperCase();
      const resolved = (clean && clean !== "-") ? clean : resolveOfficerFromPetugas(officerName);
      if (officerReguMemo.size < 5000) officerReguMemo.set(memoKey, resolved);
      return resolved;
    };

    // Resilient Indices Finder
    const woIndices = {
      name: findIndex(woHeaders, ["Nama Petugas", "Nama", "Petugas", "Name"], 10),
      ulp: findIndex(woHeaders, ["Posko", "Unit", "ULP", "ULP Id"], 3),
      regu: findIndex(woHeaders, ["Nama Regu", "User Regu", "Regu"], 9),
      cctv: findIndex(woHeaders, ["CCTV", "CCTV VIDEO/FOTO", "CCTV Status"], 42),
      tglLapor: findIndex(woHeaders, ["TGL LAP", "Tgl Lapor", "Tanggal Lapor"], 44),
      tglPengerjaan: findIndex(woHeaders, ["Tgl Pengerjaan", "Mulai", "Tanggal Mulai"], 17),
      tglSelesai: findIndex(woHeaders, ["Tgl Selesai", "Selesai", "Tanggal Selesai"], 20),
      source: findIndex(woHeaders, ["Sumber Lapor", "Sumber Laporan", "Sumber"], 4),
      reporter: findIndex(woHeaders, ["Create By", "Pelapor"], 5),
      shift: findIndex(woHeaders, ["Shift", "Shif", "Shift Regu"], 11),
      rpt: findIndex(woHeaders, ["RPT", "RPT (MENIT)"], 24),
      rct: findIndex(woHeaders, ["RCT", "RCT (MENIT)"], 25),
      rating: findIndex(woHeaders, ["Rating", "Bintang"], 26),
      noLaporan: findIndex(woHeaders, ["No Laporan", "No Lapor", "Nomor WO", "WO ID", "Laporan No"], 13)
    };

    const poHeaders = poRows[0] || [];
    const poTglIdx = findIndex(poHeaders, ["TGL", "Tgl Catat", "Tanggal PO"], 25);
    const poIndices = {
      name: findIndex(poHeaders, ["Personil Yantek", "Personil", "Nama Petugas", "Petugas"], 10),
      ulp: findIndex(poHeaders, ["Posko", "Unit", "ULP"], 3),
      regu: findIndex(poHeaders, ["Nama Regu", "User Regu", "Regu"], 8),
      cctv: findIndex(poHeaders, ["CCTV", "CCTV VIDEO/FOTO"], 24),
      noTugas: findIndex(poHeaders, ["No Tugas", "No. Tugas", "Nomor Tugas", "No Referensi"], 4)
    };

    const startMs = startDateStr ? new Date(startDateStr + "T00:00:00").getTime() : null;
    const endMs = endDateStr ? new Date(endDateStr + "T23:59:59").getTime() : null;

    // Pre-index WO timestamps + invariant row bitflags once per sheet reference
    const woKey = `${woIndices.tglLapor}:${woIndices.ulp}:${woIndices.regu}:${woIndices.name}:${woIndices.cctv}`;
    let woPre = rowPreindexWeakCache.get(woRows);
    if (!woPre || woPre.key !== woKey) {
      const timestamps = new Float64Array(woRows.length);
      const flags = new Uint8Array(woRows.length);
      const reguIndex = woIndices.regu;
      const ulpIndex = woIndices.ulp;
      const nameIndex = woIndices.name;
      const cctvIndex = woIndices.cctv;
      const tglIndex = woIndices.tglLapor;

      for (let i = 1; i < woRows.length; i++) {
        const row = woRows[i];
        if (!row || row.length === 0) {
          timestamps[i] = NaN;
          continue;
        }
        const d = this.parseDate(String(row[tglIndex] || "").trim());
        timestamps[i] = d ? d.getTime() : NaN;

        let f = 0;
        const poskoVal = ulpIndex !== -1 && ulpIndex < row.length ? String(row[ulpIndex]) : "";
        if (reguIndex === -1 || reguIndex >= row.length || GoogleSheetsService.isValidCctvRow(poskoVal, String(row[reguIndex]))) {
          f |= 1;
        }
        const hasName = nameIndex !== -1 && nameIndex < row.length && String(row[nameIndex] || "").trim() !== "";
        const hasRegu = reguIndex !== -1 && reguIndex < row.length && String(row[reguIndex] || "").trim() !== "";
        if (hasName || hasRegu) {
          f |= 2;
        }
        if (fastCheckCctv(row[cctvIndex])) {
          f |= 4;
        }
        flags[i] = f;
      }
      woPre = { key: woKey, timestamps, flags };
      rowPreindexWeakCache.set(woRows, woPre);
    }

    // Pre-index PO timestamps + invariant row bitflags once per sheet reference
    const poKey = `${poTglIdx}:${poIndices.ulp}:${poIndices.regu}:${poIndices.name}:${poIndices.cctv}`;
    let poPre = rowPreindexWeakCache.get(poRows);
    if (!poPre || poPre.key !== poKey) {
      const timestamps = new Float64Array(poRows.length);
      const flags = new Uint8Array(poRows.length);
      const reguIndex = poIndices.regu;
      const ulpIndex = poIndices.ulp;
      const nameIndex = poIndices.name;
      const cctvIndex = poIndices.cctv;

      for (let i = 1; i < poRows.length; i++) {
        const row = poRows[i];
        if (!row || row.length === 0) {
          timestamps[i] = NaN;
          continue;
        }
        const d = this.parseDate(String(row[poTglIdx] || "").trim());
        timestamps[i] = d ? d.getTime() : NaN;

        let f = 0;
        const poskoVal = ulpIndex !== -1 && ulpIndex < row.length ? String(row[ulpIndex]) : "";
        if (reguIndex === -1 || reguIndex >= row.length || GoogleSheetsService.isValidCctvRow(poskoVal, String(row[reguIndex]))) {
          f |= 1;
        }
        const hasName = nameIndex !== -1 && nameIndex < row.length && String(row[nameIndex] || "").trim() !== "";
        const hasRegu = reguIndex !== -1 && reguIndex < row.length && String(row[reguIndex] || "").trim() !== "";
        if (hasName || hasRegu) {
          f |= 2;
        }
        if (fastCheckCctv(row[cctvIndex])) {
          f |= 4;
        }
        flags[i] = f;
      }
      poPre = { key: poKey, timestamps, flags };
      rowPreindexWeakCache.set(poRows, poPre);
    }

    // Single pass WO filtering + deduplication tracking (zero temporary 1-element row wrapper arrays)
    const woTimestamps = woPre.timestamps;
    const woFlags = woPre.flags;
    const dataWoRows: any[][] = [];
    const allFilteredWoRows: any[][] = [];
    const woGroupMap = new Map<string, { firstRow: any[]; hasCctv: boolean }>();
    const allWoGroupMap = new Map<string, { firstRow: any[]; hasCctv: boolean }>();
    let latestWoDateMs = -1;
    let latestCctvDateMs = -1;
    let rawTotalWoCctv = 0;
    let dataWoIdx = 0;
    let allWoIdx = 0;

    for (let i = 1; i < woRows.length; i++) {
      const row = woRows[i];
      if (!row || row.length === 0) continue;
      const ts = woTimestamps[i];
      if (!Number.isNaN(ts)) {
        if (startMs !== null && ts < startMs) continue;
        if (endMs !== null && ts > endMs) continue;
      }
      const f = woFlags[i];
      const isCctv = (f & 4) !== 0;
      const rawNoLapo = String(row[woIndices.noLaporan] || "").trim();
      const noLapoUpper = rawNoLapo ? rawNoLapo.toUpperCase() : "";

      if ((f & 1) !== 0) {
        dataWoRows.push(row);
        const key = noLapoUpper || `EMPTY_WO_${dataWoIdx}`;
        const existing = woGroupMap.get(key);
        if (!existing) {
          woGroupMap.set(key, { firstRow: row, hasCctv: isCctv });
        } else if (isCctv) {
          existing.hasCctv = true;
        }
        dataWoIdx++;
      }

      if ((f & 2) !== 0) {
        allFilteredWoRows.push(row);
        if (isCctv) rawTotalWoCctv++;
        if (!Number.isNaN(ts)) {
          if (ts > latestWoDateMs) latestWoDateMs = ts;
          if (isCctv && ts > latestCctvDateMs) latestCctvDateMs = ts;
        }
        const key = noLapoUpper || `EMPTY_ALL_WO_${allWoIdx}`;
        const existing = allWoGroupMap.get(key);
        if (!existing) {
          allWoGroupMap.set(key, { firstRow: row, hasCctv: isCctv });
        } else if (isCctv) {
          existing.hasCctv = true;
        }
        allWoIdx++;
      }
    }

    // Single pass PO filtering + deduplication tracking
    const poTimestamps = poPre.timestamps;
    const poFlags = poPre.flags;
    const dataPoRows: any[][] = [];
    const allFilteredPoRows: any[][] = [];
    const poGroupMap = new Map<string, { firstRow: any[]; hasCctv: boolean }>();
    const allPoGroupMap = new Map<string, { firstRow: any[]; hasCctv: boolean }>();
    let latestPoDateMs = -1;
    let rawTotalPoCctv = 0;
    let dataPoIdx = 0;
    let allPoIdx = 0;

    for (let i = 1; i < poRows.length; i++) {
      const row = poRows[i];
      if (!row || row.length === 0) continue;
      const ts = poTimestamps[i];
      if (!Number.isNaN(ts)) {
        if (startMs !== null && ts < startMs) continue;
        if (endMs !== null && ts > endMs) continue;
      }
      const f = poFlags[i];
      const isCctv = (f & 4) !== 0;
      const rawNoTugas = String(row[poIndices.noTugas] || "").trim();
      const noTugasUpper = rawNoTugas ? rawNoTugas.toUpperCase() : "";

      if ((f & 1) !== 0) {
        dataPoRows.push(row);
        const key = noTugasUpper || `EMPTY_PO_${dataPoIdx}`;
        const existing = poGroupMap.get(key);
        if (!existing) {
          poGroupMap.set(key, { firstRow: row, hasCctv: isCctv });
        } else if (isCctv) {
          existing.hasCctv = true;
        }
        dataPoIdx++;
      }

      if ((f & 2) !== 0) {
        allFilteredPoRows.push(row);
        if (isCctv) rawTotalPoCctv++;
        if (!Number.isNaN(ts)) {
          if (ts > latestPoDateMs) latestPoDateMs = ts;
          if (isCctv && ts > latestCctvDateMs) latestCctvDateMs = ts;
        }
        const key = noTugasUpper || `EMPTY_ALL_PO_${allPoIdx}`;
        const existing = allPoGroupMap.get(key);
        if (!existing) {
          allPoGroupMap.set(key, { firstRow: row, hasCctv: isCctv });
        } else if (isCctv) {
          existing.hasCctv = true;
        }
        allPoIdx++;
      }
    }

    const distinctWoRows: any[][] = [];
    woGroupMap.forEach(({ firstRow, hasCctv }) => {
      const representative = [...firstRow];
      representative[woIndices.cctv] = hasCctv ? "CCTV YA" : "TIDAK";
      distinctWoRows.push(representative);
    });

    const distinctPoRows: any[][] = [];
    poGroupMap.forEach(({ firstRow, hasCctv }) => {
      const representative = [...firstRow];
      representative[poIndices.cctv] = hasCctv ? "YA" : "TIDAK";
      distinctPoRows.push(representative);
    });

    const distinctAllWoRows: any[][] = [];
    let totalValid = 0;
    allWoGroupMap.forEach(({ firstRow, hasCctv }) => {
      const representative = [...firstRow];
      representative[woIndices.cctv] = hasCctv ? "CCTV YA" : "TIDAK";
      distinctAllWoRows.push(representative);
      if (hasCctv) totalValid++;
    });

    const distinctAllPoRows: any[][] = [];
    let totalPoCctv = 0;
    allPoGroupMap.forEach(({ firstRow, hasCctv }) => {
      const representative = [...firstRow];
      representative[poIndices.cctv] = hasCctv ? "CCTV YA" : "TIDAK";
      distinctAllPoRows.push(representative);
      if (hasCctv) totalPoCctv++;
    });

    // Grouping & calculations for OFFICER PERFORMANCE + REGU PERFORMANCE in single loop per sheet
    const officerMap: { [name: string]: { ulp: string; regu: string; woTotal: number; woCctv: number; poTotal: number; poCctv: number } } = {};
    const reguPerfMap: { [reguName: string]: { ulp: string; woTotal: number; woCctv: number; poTotal: number; poCctv: number } } = {};
    const woReguJobMap = new Map<string, { regu: string; ulp: string; hasCctv: boolean }>();

    for (let idx = 0; idx < allFilteredWoRows.length; idx++) {
      const row = allFilteredWoRows[idx];
      const name = String(row[woIndices.name] || "").replace(/\s+/g, " ").trim();
      const rowRegu = woIndices.regu !== -1 && woIndices.regu < row.length ? row[woIndices.regu] : undefined;
      const cleanUlp = this.cleanUlpName(row[woIndices.ulp]);
      const regu = resolveOfficerRegu(name, rowRegu);
      const isCctv = fastCheckCctv(row[woIndices.cctv]);

      if (name) {
        let entry = officerMap[name];
        if (!entry) {
          entry = { ulp: cleanUlp, regu, woTotal: 0, woCctv: 0, poTotal: 0, poCctv: 0 };
          officerMap[name] = entry;
        } else if (entry.regu === "-" && regu !== "-") {
          entry.regu = regu;
        }
        entry.woTotal++;
        if (isCctv) entry.woCctv++;
      }

      if (regu && regu !== "-") {
        const rawNoLapo = String(row[woIndices.noLaporan] || "").trim();
        const jobKey = `${rawNoLapo ? rawNoLapo.toUpperCase() : `EMPTY_WO_${idx}`}__${regu}`;
        const existing = woReguJobMap.get(jobKey);
        if (!existing) {
          woReguJobMap.set(jobKey, { regu, ulp: cleanUlp, hasCctv: isCctv });
        } else if (isCctv) {
          existing.hasCctv = true;
        }
      }
    }

    woReguJobMap.forEach(({ regu, ulp, hasCctv }) => {
      let entry = reguPerfMap[regu];
      if (!entry) {
        entry = { ulp, woTotal: 0, woCctv: 0, poTotal: 0, poCctv: 0 };
        reguPerfMap[regu] = entry;
      }
      entry.woTotal++;
      if (hasCctv) entry.woCctv++;
    });

    const poReguJobMap = new Map<string, { regu: string; ulp: string; hasCctv: boolean }>();
    for (let idx = 0; idx < allFilteredPoRows.length; idx++) {
      const row = allFilteredPoRows[idx];
      const name = String(row[poIndices.name] || "").replace(/\s+/g, " ").trim();
      const rowRegu = poIndices.regu !== -1 && poIndices.regu < row.length ? row[poIndices.regu] : undefined;
      const cleanUlp = this.cleanUlpName(row[poIndices.ulp]);
      const regu = resolveOfficerRegu(name, rowRegu);
      const isCctv = fastCheckCctv(row[poIndices.cctv]);

      if (name) {
        let entry = officerMap[name];
        if (!entry) {
          entry = { ulp: cleanUlp, regu, woTotal: 0, woCctv: 0, poTotal: 0, poCctv: 0 };
          officerMap[name] = entry;
        } else if (entry.regu === "-" && regu !== "-") {
          entry.regu = regu;
        }
        entry.poTotal++;
        if (isCctv) entry.poCctv++;
      }

      if (regu && regu !== "-") {
        const rawNoTugas = String(row[poIndices.noTugas] || "").trim();
        const jobKey = `${rawNoTugas ? rawNoTugas.toUpperCase() : `EMPTY_PO_${idx}`}__${regu}`;
        const existing = poReguJobMap.get(jobKey);
        if (!existing) {
          poReguJobMap.set(jobKey, { regu, ulp: cleanUlp, hasCctv: isCctv });
        } else if (isCctv) {
          existing.hasCctv = true;
        }
      }
    }

    poReguJobMap.forEach(({ regu, ulp, hasCctv }) => {
      let entry = reguPerfMap[regu];
      if (!entry) {
        entry = { ulp, woTotal: 0, woCctv: 0, poTotal: 0, poCctv: 0 };
        reguPerfMap[regu] = entry;
      }
      entry.poTotal++;
      if (hasCctv) entry.poCctv++;
    });

    const officerPerformance: OfficerPerformance[] = Object.keys(officerMap).map(name => {
      const o = officerMap[name];
      const persenWo = o.woTotal > 0 ? ((o.woCctv / o.woTotal) * 100).toFixed(1) + "%" : "100%";
      const persenPo = o.poTotal > 0 ? ((o.poCctv / o.poTotal) * 100).toFixed(1) + "%" : "100%";
      return {
        name,
        regu: o.regu,
        ulp: o.ulp,
        jumlahWoTotal: o.woTotal,
        totalWoPakaiCctv: o.woCctv,
        persenWo,
        jumlahPoTotal: o.poTotal,
        totalPoPakaiCctv: o.poCctv,
        persenPo
      };
    });

    const standardUlps = ["BUKITTINGGI", "PADANG PANJANG", "LUBUK SIKAPING", "LUBUK BASUNG", "SIMPANG EMPAT", "BASO", "KOTO TUO"];

    // Grouping & calculations for ULP PERFORMANCE using DISTINCT active-date data grouped by Posko column
    const ulpMap: { [ulpName: string]: { woTotal: number; woCctv: number; poTotal: number; poCctv: number } } = {};
    standardUlps.forEach(ulp => {
      ulpMap[ulp] = { woTotal: 0, woCctv: 0, poTotal: 0, poCctv: 0 };
    });

    for (let i = 0; i < distinctAllWoRows.length; i++) {
      const row = distinctAllWoRows[i];
      const rawPosko = woIndices.ulp !== -1 && woIndices.ulp < row.length ? String(row[woIndices.ulp] || "").trim() : "";
      if (!rawPosko) continue;
      const cleanUlp = this.cleanUlpName(rawPosko);
      if (cleanUlp) {
        if (!ulpMap[cleanUlp]) {
          ulpMap[cleanUlp] = { woTotal: 0, woCctv: 0, poTotal: 0, poCctv: 0 };
        }
        ulpMap[cleanUlp].woTotal++;
        if (fastCheckCctv(row[woIndices.cctv])) {
          ulpMap[cleanUlp].woCctv++;
        }
      }
    }

    for (let i = 0; i < distinctAllPoRows.length; i++) {
      const row = distinctAllPoRows[i];
      const rawPosko = poIndices.ulp !== -1 && poIndices.ulp < row.length ? String(row[poIndices.ulp] || "").trim() : "";
      if (!rawPosko) continue;
      const cleanUlp = this.cleanUlpName(rawPosko);
      if (cleanUlp) {
        if (!ulpMap[cleanUlp]) {
          ulpMap[cleanUlp] = { woTotal: 0, woCctv: 0, poTotal: 0, poCctv: 0 };
        }
        ulpMap[cleanUlp].poTotal++;
        if (fastCheckCctv(row[poIndices.cctv])) {
          ulpMap[cleanUlp].poCctv++;
        }
      }
    }

    const ulpPerformance: ULPPerformance[] = Object.keys(ulpMap).map(ulp => {
      const u = ulpMap[ulp];
      const persenWo = u.woTotal > 0 ? ((u.woCctv / u.woTotal) * 100).toFixed(1) + "%" : "100%";
      const persenPo = u.poTotal > 0 ? ((u.poCctv / u.poTotal) * 100).toFixed(1) + "%" : "100%";
      const totalCctv = u.woCctv + u.poCctv;
      const totalJobs = u.woTotal + u.poTotal;
      const persenPenggunaanCctv = totalJobs > 0 ? ((totalCctv / totalJobs) * 100).toFixed(1) + "%" : "100%";

      return {
        ulp,
        jumlahWoTotal: u.woTotal,
        totalWoPakaiCctv: u.woCctv,
        persenWo,
        jumlahPoTotal: u.poTotal,
        totalPoPakaiCctv: u.poCctv,
        persenPo,
        persenPenggunaanCctv
      };
    });

    const reguPerformance: ReguPerformance[] = Object.keys(reguPerfMap).map(regu => {
      const r = reguPerfMap[regu];
      const persenWo = r.woTotal > 0 ? ((r.woCctv / r.woTotal) * 100).toFixed(1) + "%" : "100%";
      const persenPo = r.poTotal > 0 ? ((r.poCctv / r.poTotal) * 100).toFixed(1) + "%" : "100%";
      const totalCctv = r.woCctv + r.poCctv;
      const totalJobs = r.woTotal + r.poTotal;
      const persenPenggunaanCctv = totalJobs > 0 ? ((totalCctv / totalJobs) * 100).toFixed(1) + "%" : "100%";

      return {
        regu,
        ulp: r.ulp,
        jumlahWoTotal: r.woTotal,
        totalWoPakaiCctv: r.woCctv,
        persenWo,
        jumlahPoTotal: r.poTotal,
        totalPoPakaiCctv: r.poCctv,
        persenPo,
        persenPenggunaanCctv
      };
    });

    let cctvCounter = 1;
    const cctvUsage: CCTVUsage[] = Object.keys(officerMap).map(name => {
      const o = officerMap[name];
      const persenWo = o.woTotal > 0 ? ((o.woCctv / o.woTotal) * 100).toFixed(1) + "%" : "100%";
      const persenPo = o.poTotal > 0 ? ((o.poCctv / o.poTotal) * 100).toFixed(1) + "%" : "100%";
      const totalCctv = o.woCctv + o.poCctv;
      const totalJobs = o.woTotal + o.poTotal;
      const persenPenggunaanCctv = totalJobs > 0 ? ((totalCctv / totalJobs) * 100).toFixed(1) + "%" : "100%";

      return {
        no: cctvCounter++,
        namaPetugas: name,
        ulp: o.ulp,
        jumlahWoTotal: o.woTotal,
        totalWoPakaiCctv: o.woCctv,
        persenWo,
        jumlahPoTotal: o.poTotal,
        totalPoPakaiCctv: o.poCctv,
        persenPo,
        persenPenggunaanCctv
      };
    });

    // For Anomalies - Parse upfront
    const anomaliHeaders = anomaliRows[0] || [];
    const anomNoIdx = findIndex(anomaliHeaders, ["NOMOR WO YANTEK DENGAN CCTV\ncth: (G....../P0.....)", "No Laporan", "Nomor WO", "WO ID"], 1);
    const anomUlpIdx = findIndex(anomaliHeaders, ["POSKO ULP", "ULP"], 2);
    const anomReguIdx = findIndex(anomaliHeaders, ["USER REGU"], 3);
    const anomTglIdx = findIndex(anomaliHeaders, ["TANGGAL WO", "Timestamp"], 4);
    const anomManjiIdx = findIndex(anomaliHeaders, ["MANJI"], 22);
    const anomTypeIdx = findIndex(anomaliHeaders, ["Anomali", "Jenis Anomali"], 8);
    const anomDescIdx = findIndex(anomaliHeaders, ["KETERANGAN ANOMALI", "Deskripsi"], 9);

    const cctvColIdx = findIndex(anomaliHeaders, ["CCTV"], 10);
    const rambuColIdx = findIndex(anomaliHeaders, ["Rambu Kerja"], 11);
    const ps4ColIdx = findIndex(anomaliHeaders, ["PS4"], 12);
    const apdColIdx = findIndex(anomaliHeaders, ["APD Tunjuk Sebut"], 13);
    const ccvColIdx = findIndex(anomaliHeaders, ["Konfirmasi CCV"], 14);
    const alatColIdx = findIndex(anomaliHeaders, ["Kelengkapan Alat Kerja & Material"], 15);
    const wpColIdx = findIndex(anomaliHeaders, ["WP & JSA"], 16);
    const hsseColIdx = findIndex(anomaliHeaders, ["Laporan Yandal ke HSSE Sebelum Bekerja"], 17);
    const briefingColIdx = findIndex(anomaliHeaders, ["Safety Briefing"], 18);
    const listrikColIdx = findIndex(anomaliHeaders, ["Antisipasi tersengat Listrik"], 19);
    const jatuhColIdx = findIndex(anomaliHeaders, ["Antisipasi Terjatuh dari Ketinggian"], 20);
    const selesaiColIdx = findIndex(anomaliHeaders, ["Laporan Pekerjaan Selesai"], 21);
    const foto1ColIdx = findIndex(anomaliHeaders, ["FOTO EVIDEN 1", "EVIDEN 1"], -1);
    const foto2ColIdx = findIndex(anomaliHeaders, ["FOTO EVIDEN 2", "EVIDEN 2"], -1);

    // Pre-index ANOMALI timestamps + full anomali invariant stats once per sheet reference
    const anomKey = `${anomManjiIdx}:${anomTglIdx}`;
    let anomCacheEntry = anomaliInvariantWeakCache.get(anomaliRows);
    if (!anomCacheEntry || anomCacheEntry.key !== anomKey) {
      const timestamps = new Float64Array(anomaliRows.length);
      let fullCount = 0;
      let latestAnomMs = -1;
      for (let i = 1; i < anomaliRows.length; i++) {
        const row = anomaliRows[i];
        if (!row || row.length === 0) {
          timestamps[i] = NaN;
          continue;
        }
        let tglStr = "";
        if (anomManjiIdx < row.length) {
          tglStr = String(row[anomManjiIdx] || "").trim();
        }
        if (!tglStr) {
          tglStr = String(row[anomTglIdx] || "").trim();
        }
        const d = this.parseDate(tglStr);
        const ts = d ? d.getTime() : NaN;
        timestamps[i] = ts;

        if (String(row[0] || "").trim() !== "") {
          fullCount++;
          if (!Number.isNaN(ts) && ts > latestAnomMs) {
            latestAnomMs = ts;
          }
        }
      }
      anomCacheEntry = {
        key: anomKey,
        timestamps,
        fullAnomCount: fullCount,
        latestAnomaliDateMs: latestAnomMs,
      };
      anomaliInvariantWeakCache.set(anomaliRows, anomCacheEntry);
    }

    const dataAnomRows: any[][] = [];
    for (let i = 1; i < anomaliRows.length; i++) {
      const row = anomaliRows[i];
      if (!row || row.length === 0) continue;
      const ts = anomCacheEntry.timestamps[i];
      if (!Number.isNaN(ts)) {
        if (startMs !== null && ts < startMs) continue;
        if (endMs !== null && ts > endMs) continue;
      }
      const anomValue = String(row[anomTypeIdx] || "").trim().toUpperCase();
      if (anomValue === "ANOMALI") {
        dataAnomRows.push(row);
      }
    }

    const totalBaca = distinctAllWoRows.length;
    const tidakValid = totalBaca - totalValid;
    const totalPo = distinctAllPoRows.length;

    const latestWoDate = this.formatDateIndo(latestWoDateMs !== -1 ? new Date(latestWoDateMs) : null);
    const latestCctvDate = this.formatDateIndo(latestCctvDateMs !== -1 ? new Date(latestCctvDateMs) : null);
    const latestPoDate = this.formatDateIndo(latestPoDateMs !== -1 ? new Date(latestPoDateMs) : null);
    const latestAnomaliDate = this.formatDateIndo(anomCacheEntry.latestAnomaliDateMs !== -1 ? new Date(anomCacheEntry.latestAnomaliDateMs) : null);

    const rawTotalWo = allFilteredWoRows.length;
    const rawTotalPo = allFilteredPoRows.length;
    const rawTotalCctv = rawTotalWoCctv + rawTotalPoCctv;

    const summary = {
      totalBaca,
      totalValid,
      tidakValid,
      totalPo: rawTotalPo,
      totalPoCctv,
      distinctTotalWo: totalBaca,
      distinctTotalWoCctv: totalValid,
      distinctTotalPo: totalPo,
      distinctTotalPoCctv: totalPoCctv,
      lastSync: new Date().toLocaleString('id-ID'),
      dataAktif: rawTotalWo + rawTotalPo,
      totalWo: rawTotalWo,
      latestWoDate,
      totalCctv: rawTotalCctv,
      latestCctvDate,
      latestPoDate,
      totalAnomali: anomCacheEntry.fullAnomCount,
      latestAnomaliDate,
    };

    // Single-pass RPT & RCT SLA averages, shift distribution, and overshoot counters
    const distinctWoLen = distinctWoRows.length;
    const rctVals = new Float64Array(distinctWoLen);
    let highestRpt = 0;
    let highestRct = 0;
    let countRptOver30 = 0;
    let countRptOver45 = 0;
    let sumRpt = 0;
    let sumRct = 0;
    const woOverSlaRptList: any[][] = [];
    const shiftsCounts: { [shift: string]: number } = { "SHIFT 1": 0, "SHIFT 2": 0, "SHIFT 3": 0 };
    const rptOvershootByOfficer: { [name: string]: number } = {};
    const ulpOverSlaCount: { [ulp: string]: number } = {};

    for (let i = 0; i < distinctWoLen; i++) {
      const row = distinctWoRows[i];
      const rpt = parseFloat(String(row[woIndices.rpt]).replace(",", ".")) || 0;
      const rct = parseFloat(String(row[woIndices.rct]).replace(",", ".")) || 0;
      rctVals[i] = rct;

      if (rpt > highestRpt) highestRpt = rpt;
      if (rct > highestRct) highestRct = rct;
      sumRpt += rpt;
      sumRct += rct;

      if (rpt >= 30) {
        countRptOver30++;
        if (rpt >= 45) countRptOver45++;
        const name = String(row[woIndices.name] || "").trim();
        woOverSlaRptList.push([
          row[woIndices.noLaporan] || row[0] || "",
          row[woIndices.tglLapor] || "",
          row[woIndices.name] || "",
          row[woIndices.rpt] || "",
          row[woIndices.rct] || ""
        ]);
        if (name) {
          rptOvershootByOfficer[name] = (rptOvershootByOfficer[name] || 0) + 1;
        }
        const ulp = this.cleanUlpName(row[woIndices.ulp]);
        ulpOverSlaCount[ulp] = (ulpOverSlaCount[ulp] || 0) + 1;
      }

      let shift = String(row[woIndices.shift] || "").trim().toUpperCase();
      if (shift === "PAGI") shift = "SHIFT 1";
      else if (shift === "SORE") shift = "SHIFT 2";
      else if (shift === "MALAM") shift = "SHIFT 3";
      if (shift in shiftsCounts) {
        shiftsCounts[shift]++;
      }
    }

    const avgRpt = distinctWoLen > 0 ? parseFloat((sumRpt / distinctWoLen).toFixed(1)) : 0;
    const avgRct = distinctWoLen > 0 ? parseFloat((sumRct / distinctWoLen).toFixed(1)) : 0;

    const shiftDistribution = Object.keys(shiftsCounts).map(name => ({
      name,
      value: shiftsCounts[name]
    }));

    const rctSlaThreshold = highestRct >= 120 ? 120 : (highestRct >= 60 ? 60 : 30);
    const rctOvershootByOfficer: { [name: string]: number } = {};
    for (let i = 0; i < distinctWoLen; i++) {
      if (rctVals[i] >= rctSlaThreshold) {
        const name = String(distinctWoRows[i][woIndices.name] || "").trim();
        if (name) {
          rctOvershootByOfficer[name] = (rctOvershootByOfficer[name] || 0) + 1;
        }
      }
    }

    const officerOverSlaRpt = Object.keys(rptOvershootByOfficer).map(name => ({
      name,
      count: rptOvershootByOfficer[name]
    })).sort((a,b) => b.count - a.count).slice(0, 5);

    const officerOverSlaRct = Object.keys(rctOvershootByOfficer).map(name => ({
      name,
      count: rctOvershootByOfficer[name]
    })).sort((a,b) => b.count - a.count).slice(0, 5);

    const overSlaUlpDistribution = Object.keys(ulpOverSlaCount).map(name => ({
      name,
      value: ulpOverSlaCount[name]
    }));

    const overSla: OverSLAData = {
      totalGangguan: distinctWoLen,
      highestRpt,
      highestRct,
      countRptOver30,
      countRptOver45,
      avgRpt,
      avgRct,
      woOverSlaRptList,
      shiftDistribution,
      officerOverSlaRpt,
      officerOverSlaRct,
      ulpDistribution: overSlaUlpDistribution
    };

    // ==========================================
    // CRITICAL REQUIREMENT: OFF-LINE UNIQUE DEDUPLICATION FOR RATING CARD, Ringkasan Data ULP, Rating Per Kantor Pelayanan, and PERSENTASE WO PER UNIT (ULP)
    // ==========================================
    const uniqueWoMap = new Map<string, any[]>();
    dataWoRows.forEach(row => {
      const noLaporan = String(row[13] || "").trim();
      if (noLaporan) {
        const existing = uniqueWoMap.get(noLaporan);
        if (!existing) {
          uniqueWoMap.set(noLaporan, row);
        } else {
          // Prefer compiling rows having a customer star rating
          const existingRating = String(existing[woIndices.rating] || "").trim();
          const currentRating = String(row[woIndices.rating] || "").trim();
          if (!existingRating && currentRating) {
            uniqueWoMap.set(noLaporan, row);
          }
        }
      }
    });

    const uniqueWoRowsForRating = Array.from(uniqueWoMap.values());

    const plnMobileRows = uniqueWoRowsForRating.filter(row => {
      const src = String(row[woIndices.source] || "").trim();
      return src.toLowerCase() === "pln mobile";
    });

    const totalWoPlnMobile = plnMobileRows.length;
    let rating5 = 0;
    let rating34 = 0;
    let rating12 = 0;
    let noRating = 0;

    plnMobileRows.forEach(row => {
      const r = String(row[woIndices.rating] || "").trim();
      if (r === "5") rating5++;
      else if (r === "3" || r === "4") rating34++;
      else if (r === "1" || r === "2") rating12++;
      else noRating++;
    });

    // O(N) single-pass lookup for Rating officers per No Laporan
    const woOfficersByNoLaporan = new Map<string, string[]>();
    const officerToUlpRatingMap = new Map<string, string>();
    const officerToReguRatingMap = new Map<string, string>();

    for (let i = 0; i < dataWoRows.length; i++) {
      const r = dataWoRows[i];
      const name = String(r[woIndices.name] || "").trim();
      if (name) {
        if (!officerToUlpRatingMap.has(name)) {
          officerToUlpRatingMap.set(name, this.cleanUlpName(r[woIndices.ulp]));
        }
        if (!officerToReguRatingMap.has(name)) {
          officerToReguRatingMap.set(name, String(r[9] || "REGU ALFA").trim().toUpperCase());
        }
      }
      const code = String(r[13] || "").trim();
      if (code && name) {
        let list = woOfficersByNoLaporan.get(code);
        if (!list) {
          woOfficersByNoLaporan.set(code, [name]);
        } else if (!list.includes(name)) {
          list.push(name);
        }
      }
    }

    const totalWoPlnMobileList: any[][] = [];
    const rating5List: any[][] = [];
    const rating34List: any[][] = [];
    const rating12List: any[][] = [];
    const noRatingList: any[][] = [];
    const officerRatingsMap: { [name: string]: { totalPM: number; r5: number; r34: number; r12: number; none: number } } = {};

    for (let i = 0; i < plnMobileRows.length; i++) {
      const row = plnMobileRows[i];
      const noLaporan = String(row[13] || "").trim();
      const rate = String(row[woIndices.rating] || "").trim();
      const uniqueAssigned = woOfficersByNoLaporan.get(noLaporan) || [];
      const officersStr = uniqueAssigned.length > 0 ? uniqueAssigned.join(", ") : String(row[woIndices.name] || "");

      const mappedTuple = [
        row[13] || "",
        row[woIndices.tglLapor] || "",
        officersStr,
        this.cleanUlpName(row[woIndices.ulp]),
        rate || "-",
        String(row[woIndices.source] || "").trim(),
        String(row[woIndices.regu] || "REGU ALFA").trim().toUpperCase()
      ];

      totalWoPlnMobileList.push(mappedTuple);
      if (rate === "5") {
        rating5List.push(mappedTuple);
      } else if (rate === "3" || rate === "4") {
        rating34List.push(mappedTuple);
      } else if (rate === "1" || rate === "2") {
        rating12List.push(mappedTuple);
      } else {
        noRatingList.push(mappedTuple);
      }

      for (let j = 0; j < uniqueAssigned.length; j++) {
        const name = uniqueAssigned[j];
        let entry = officerRatingsMap[name];
        if (!entry) {
          entry = { totalPM: 0, r5: 0, r34: 0, r12: 0, none: 0 };
          officerRatingsMap[name] = entry;
        }
        entry.totalPM++;
        if (rate === "5") entry.r5++;
        else if (rate === "3" || rate === "4") entry.r34++;
        else if (rate === "1" || rate === "2") entry.r12++;
        else entry.none++;
      }
    }

    const officerRatings: OfficerRating[] = Object.keys(officerRatingsMap).map(name => {
      const o = officerRatingsMap[name];
      const ulp = officerToUlpRatingMap.get(name) || "BUKITTINGGI";
      const regu = officerToReguRatingMap.get(name) || "REGU ALFA";
      const cumPct = o.totalPM > 0 ? Math.round((o.r5 / o.totalPM) * 100) : 100;
      return {
        name,
        ulp,
        regu,
        totalWoPlnMobile: o.totalPM,
        rating5: o.r5,
        rating34: o.r34,
        rating12: o.r12,
        noRating: o.none,
        percentageKomulatif: cumPct + "%"
      };
    }).sort((a,b) => b.totalWoPlnMobile - a.totalWoPlnMobile);

    // KP Ratings Map
    const kpRatingsMap: { [kpKey: string]: { ulp: string; regu: string; totalPM: number; r5: number; r34: number; r12: number; none: number } } = {};
    
    plnMobileRows.forEach(row => {
      const ulp = this.cleanUlpName(row[woIndices.ulp]);
      const regu = String(row[9] || "REGU ALFA").trim().toUpperCase();
      const kpKey = `${ulp}_${regu}`;
      const rate = String(row[woIndices.rating] || "").trim();

      if (!kpRatingsMap[kpKey]) {
        kpRatingsMap[kpKey] = { ulp, regu, totalPM: 0, r5: 0, r34: 0, r12: 0, none: 0 };
      }

      kpRatingsMap[kpKey].totalPM++;
      if (rate === "5") kpRatingsMap[kpKey].r5++;
      else if (rate === "3" || rate === "4") kpRatingsMap[kpKey].r34++;
      else if (rate === "1" || rate === "2") kpRatingsMap[kpKey].r12++;
      else kpRatingsMap[kpKey].none++;
    });

    const kpRatings: KPRating[] = Object.keys(kpRatingsMap).map(key => {
      const k = kpRatingsMap[key];
      const cumPct = k.totalPM > 0 ? Math.round((k.r5 / k.totalPM) * 100) : 100;
      return {
        namaKp: k.regu,
        ulp: k.ulp,
        regu: k.regu,
        totalWoPlnMobile: k.totalPM,
        rating5: k.r5,
        rating34: k.r34,
        rating12: k.r12,
        noRating: k.none,
        percentageKomulatif: cumPct + "%"
      };
    }).sort((a,b) => b.totalWoPlnMobile - a.totalWoPlnMobile);

    // ULP Ratings Map
    const ulpRatingsMap: { [ulp: string]: { totalPM: number; r5: number; r34: number; r12: number; none: number } } = {};
    standardUlps.forEach(u => {
      ulpRatingsMap[u] = { totalPM: 0, r5: 0, r34: 0, r12: 0, none: 0 };
    });

    plnMobileRows.forEach(row => {
      const ulp = this.cleanUlpName(row[woIndices.ulp]);
      const rate = String(row[woIndices.rating] || "").trim();

      if (!ulpRatingsMap[ulp]) {
        ulpRatingsMap[ulp] = { totalPM: 0, r5: 0, r34: 0, r12: 0, none: 0 };
      }

      ulpRatingsMap[ulp].totalPM++;
      if (rate === "5") ulpRatingsMap[ulp].r5++;
      else if (rate === "3" || rate === "4") ulpRatingsMap[ulp].r34++;
      else if (rate === "1" || rate === "2") ulpRatingsMap[ulp].r12++;
      else ulpRatingsMap[ulp].none++;
    });

    const ulpRatings: ULPRating[] = Object.keys(ulpRatingsMap).map(ulp => {
      const u = ulpRatingsMap[ulp];
      const cumPct = u.totalPM > 0 ? Math.round((u.r5 / u.totalPM) * 100) : 100;
      return {
        namaUlp: ulp,
        totalWoPlnMobile: u.totalPM,
        rating5: u.r5,
        rating34: u.r34,
        rating12: u.r12,
        noRating: u.none,
        percentageKomulatif: cumPct + "%"
      };
    }).sort((a,b) => b.totalWoPlnMobile - a.totalWoPlnMobile);

    const totalFeedback = rating5 + rating34 + rating12;
    const avgRating = totalFeedback > 0 
      ? parseFloat(((rating5 * 5 + rating34 * 3.5 + rating12 * 1.5) / totalFeedback).toFixed(1))
      : 5.0;

    const rating: RatingData = {
      officerRatings,
      summary: {
        avgRating,
        totalFeedback
      },
      totalWoPlnMobile,
      rating5,
      rating34,
      rating12,
      noRating,
      totalWoPlnMobileList,
      rating5List,
      rating34List,
      rating12List,
      noRatingList,
      kpRatings,
      ulpRatings
    };

    // Anomalies parsing already executed upfront:
    // anomaliHeaders, anomNoIdx, anomUlpIdx, anomReguIdx, anomTglIdx, anomTypeIdx, anomDescIdx, dataAnomRows

    let chronologyAnomalies = 0;
    let missingCheckInOut = 0;
    let extremeDuration = 0;
    let missingOfficer = 0;
    const anomaliList: any[][] = [];

    const woDetailsMap = new Map<string, { officer: string; rpt: string; rct: string }>();
    dataWoRows.forEach(row => {
      const code = String(row[13] || "").trim();
      if (code) {
        woDetailsMap.set(code, {
          officer: String(row[10] || "").trim(),
          rpt: String(row[24] || "0"),
          rct: String(row[25] || "0")
        });
      }
    });

    dataAnomRows.forEach(row => {
      const noLaporan = String(row[anomNoIdx] || "").trim();
      if (!noLaporan) return;

      const rawUlp = String(row[anomUlpIdx] || "").trim();
      const cleanUlp = this.cleanUlpName(rawUlp);
      const userRegu = String(row[anomReguIdx] || "").trim();

      const woDetails = woDetailsMap.get(noLaporan);
      const officerName = woDetails?.officer || userRegu || "PETUGAS YANTEK";
      const rpt = woDetails?.rpt || "0";
      const rct = woDetails?.rct || "0";

      const typeRaw = String(row[anomTypeIdx] || "").trim().toUpperCase();
      const descRaw = String(row[anomDescIdx] || "").trim();

      let type = "KRONOLOGI MINIM";
      let desc = descRaw || "Isian laporan tindakan perbaikan di lapangan kurang lengkap atau tidak sesuai standard.";

      // Search both typeRaw and descRaw to classify the anomaly category correctly
      const combined = (typeRaw + " " + desc.toUpperCase());

      if (combined.includes("KRONOLOGI") || combined.includes("MINIM")) {
        type = "KRONOLOGI MINIM";
        chronologyAnomalies++;
      } else if (combined.includes("CHECK") || combined.includes("LOG") || combined.includes("KOORDINAT")) {
        type = "CHECK IN/OUT TIDAK VALID";
        missingCheckInOut++;
      } else if (combined.includes("DURASI") || combined.includes("EKSTRIM") || combined.includes("SLA")) {
        type = "DURASI EKSTRIM";
        extremeDuration++;
      } else {
        type = "DUPLIKAT FOTO / PETUGAS";
        missingOfficer++;
      }

      let rowDateStr = "";
      if (anomManjiIdx < row.length) {
        rowDateStr = String(row[anomManjiIdx] || "").trim();
      }
      if (!rowDateStr) {
        rowDateStr = String(row[anomTglIdx] || "").trim();
      }

      anomaliList.push([
        noLaporan,
        rowDateStr || row[0] || "",
        officerName,
        cleanUlp,
        type,
        desc,
        rpt,
        rct,
        String(row[cctvColIdx] || "").trim(),
        String(row[rambuColIdx] || "").trim(),
        String(row[ps4ColIdx] || "").trim(),
        String(row[apdColIdx] || "").trim(),
        String(row[ccvColIdx] || "").trim(),
        String(row[alatColIdx] || "").trim(),
        String(row[wpColIdx] || "").trim(),
        String(row[hsseColIdx] || "").trim(),
        String(row[briefingColIdx] || "").trim(),
        String(row[listrikColIdx] || "").trim(),
        String(row[jatuhColIdx] || "").trim(),
        String(row[selesaiColIdx] || "").trim(),
        foto1ColIdx !== -1 ? String(row[foto1ColIdx] || "").trim() : "",
        foto2ColIdx !== -1 ? String(row[foto2ColIdx] || "").trim() : ""
      ]);
    });



    const ulpAnoms: { [ulpName: string]: number } = {};
    const typeAnoms: { [type: string]: number } = {};
    const officerAnoms: { [name: string]: number } = {};

    anomaliList.forEach(row => {
      const oName = row[2];
      const uUnit = row[3];
      const aType = row[4];

      ulpAnoms[uUnit] = (ulpAnoms[uUnit] || 0) + 1;
      typeAnoms[aType] = (typeAnoms[aType] || 0) + 1;
      officerAnoms[oName] = (officerAnoms[oName] || 0) + 1;
    });

    const anomali: AnomaliData = {
      totalAnomali: anomaliList.length,
      chronologyAnomalies,
      missingCheckInOut,
      extremeDuration,
      missingOfficer,
      anomaliList,
      ulpDistribution: Object.keys(ulpAnoms).map(name => ({ name, value: ulpAnoms[name] })),
      typeDistribution: Object.keys(typeAnoms).map(name => ({ name, value: typeAnoms[name] })),
      officerDistribution: Object.keys(officerAnoms).map(name => ({ name, count: officerAnoms[name] }))
    };

    const compiledResult: DashboardData = {
      officerPerformance,
      ulpPerformance,
      reguPerformance,
      cctvUsage,
      summary,
      allUlps: standardUlps,
      allPoskos: standardUlps.map(u => `POSKO ${u}`),
      overSla,
      rating,
      anomali,
      vccData: vccRows,
      rawWoRows: dataWoRows,
      rawPoRows: dataPoRows,
      allWoRows: allFilteredWoRows,
      allPoRows: allFilteredPoRows,
      distinctWoRows,
      distinctPoRows,
      distinctAllWoRows,
      distinctAllPoRows,
      woHeaders,
      poHeaders,
      woIndices,
      poIndices
    };

    if (compiledResultCache.length >= MAX_COMPILED_CACHE) {
      compiledResultCache.shift();
    }
    compiledResultCache.push({
      key: cacheKey,
      woRows,
      poRows,
      anomaliRows,
      vccRows,
      reguRows,
      petugasRows,
      data: compiledResult,
    });

    return compiledResult;
  }

  /**
   * Safe parser for custom url inputs stored in localStorage via proxy
   */
  private static async fetchAndParseRealSheets(
    woUrl: string | null,
    poUrl: string | null,
    start: string,
    end: string,
    ulp: string
  ): Promise<DashboardData> {
    const woRows: any[][] = [];
    const poRows: any[][] = [];

    if (woUrl || poUrl) {
      const [parsedWo, parsedPo] = await Promise.all([
        woUrl
          ? fetch(`/api/sheets?customUrl=${encodeURIComponent(woUrl)}`).then(async (response) => {
              if (!response.ok) {
                throw new Error(`Google Sheet WO custom fetch via proxy failed with status ${response.status}`);
              }
              return parseCsvAsync(await response.text());
            })
          : Promise.resolve([]),
        poUrl
          ? fetch(`/api/sheets?customUrl=${encodeURIComponent(poUrl)}`).then(async (response) => {
              if (!response.ok) {
                throw new Error(`Google Sheet PO custom fetch via proxy failed with status ${response.status}`);
              }
              return parseCsvAsync(await response.text());
            })
          : Promise.resolve([]),
      ]);
      if (parsedWo.length > 0) woRows.push(...parsedWo);
      if (parsedPo.length > 0) poRows.push(...parsedPo);
    }

    if (woRows.length === 0 && poRows.length === 0) {
      throw new Error("Local custom url proxy parsing failed or returned empty sheets.");
    }

    return this.compileDashboardDataFromRaw(woRows, poRows, [["Timestamp", "NOMOR WO YANTEK DENGAN CCTV", "POSKO ULP", "USER REGU", "TANGGAL WO", "Anomali", "KETERANGAN ANOMALI"]], start, end, ulp);
  }

  /**
   * Fallback mock data generator matching the specified model profiles
   */
  private static generateMockDashboardData(
    startDateStr: string,
    endDateStr: string,
    selectedUlp: string
  ): DashboardData {
    const start = startDateStr ? new Date(startDateStr) : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const end = endDateStr ? new Date(endDateStr) : new Date();

    const ulps = [
      "BUKITTINGGI",
      "PADANG PANJANG",
      "LUBUK SIKAPING",
      "LUBUK BASUNG",
      "SIMPANG EMPAT",
      "BASO",
      "KOTO TUO"
    ];

    const poskos = [
      "POSKO BUKITTINGGI",
      "POSKO PADANG PANJANG",
      "POSKO LUBUK SIKAPING",
      "POSKO LUBUK BASUNG",
      "POSKO SIMPANG EMPAT",
      "POSKO BASO",
      "POSKO KOTO TUO"
    ];

    const officersByUlp: { [key: string]: { name: string; regu: string }[] } = {
      "BUKITTINGGI": [
        { name: "REDI SATRIA", regu: "REGU ALFA" },
        { name: "AHLUL REZKI", regu: "REGU BETA" },
        { name: "YUDHA EKA", regu: "REGU CHARLIE" }
      ],
      "PADANG PANJANG": [
        { name: "ZULFIKRI", regu: "REGU ALFA" },
        { name: "IKHSAN MAULANA", regu: "REGU BETA" },
        { name: "SYUKRI AMIN", regu: "REGU CHARLIE" }
      ],
      "LUBUK SIKAPING": [
        { name: "DEDI SAPUTRA", regu: "REGU ALFA" },
        { name: "RINALDI", regu: "REGU BETA" },
        { name: "NOVAL RIZKI", regu: "REGU CHARLIE" }
      ],
      "LUBUK BASUNG": [
        { name: "FITRA JUNAIDI", regu: "REGU ALFA" },
        { name: "HARI KURNIAWAN", regu: "REGU BETA" },
        { name: "BOBBY PRATAMA", regu: "REGU CHARLIE" }
      ],
      "SIMPANG EMPAT": [
        { name: "MOHD NASIR", regu: "REGU ALFA" },
        { name: "EKO PRASETYO", regu: "REGU BETA" },
        { name: "SUHENDRI", regu: "REGU CHARLIE" }
      ],
      "BASO": [
        { name: "YUSUF HARAHAP", regu: "REGU ALFA" },
        { name: "ADITYA WARMAN", regu: "REGU BETA" },
        { name: "RIDHO ILLAHI", regu: "REGU CHARLIE" }
      ],
      "KOTO TUO": [
        { name: "FEBRI RAMADHAN", regu: "REGU ALFA" },
        { name: "SANDI AGUSTIAN", regu: "REGU BETA" },
        { name: "TOLIB SAPUTRA", regu: "REGU CHARLIE" }
      ]
    };

    const diffTime = Math.abs(end.getTime() - start.getTime());
    const daysDiff = Math.max(1, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));
    const seed = start.getDate() + end.getDate() + daysDiff * 10;
    const seededRandom = (s: number) => {
      const x = Math.sin(s) * 10000;
      return x - Math.floor(x);
    };

    const rawWoRows: any[][] = [];
    const rawPoRows: any[][] = [];

    let trackerId = 500200;
    let seededIndex = seed;

    ulps.forEach((ulp) => {
      const officers = officersByUlp[ulp] || [];
      officers.forEach((officer) => {
        const jobsCount = Math.ceil(daysDiff * 1.35 + (seededRandom(seededIndex++) * 5));
        for (let i = 0; i < jobsCount; i++) {
          trackerId++;
          const randSource = seededRandom(seededIndex++) > 0.3 ? "PLN Mobile" : "Call PLN 123";
          const rpt = Math.round(5 + seededRandom(seededIndex++) * 55);
          const rct = Math.round(15 + seededRandom(seededIndex++) * 180);
          const shiftIdx = Math.floor(seededRandom(seededIndex++) * 3);
          const shifts = ["SHIFT 1", "SHIFT 2", "SHIFT 3"];
          const shift = shifts[shiftIdx];

          const isCctvUsed = seededRandom(seededIndex++) > 0.25;
          const reportDate = new Date(start.getTime() + seededRandom(seededIndex++) * diffTime);
          const executionDate = new Date(reportDate.getTime() + 10 * 60 * 1000);
          const completionDate = new Date(executionDate.getTime() + rct * 60 * 1000);

          rawWoRows.push([
            trackerId.toString(),
            reportDate.toLocaleString('id-ID'), // 1: Tgl Lapor
            ulp, // 2: Unit
            officer.name, // 3: Nama Petugas
            isCctvUsed ? "CCTV YA" : "TIDAK PAKAI CCTV", // 4: CCTV
            randSource, // 5: Sumber
            "REPORTER_MOCK", // 6: Reporter
            shift, // 7: Shift
            rpt.toString(), // 8: RPT
            rct.toString(), // 9: RCT
            officer.name, // 10: Nama Petugas (match woIndices.name = 10 fallback)
            shift, // 11: Shift
            reportDate.toLocaleString('id-ID'), // 12
            `G260618${trackerId}`, // 13: No Laporan
            reportDate.toLocaleString('id-ID'), // 14: Tgl Lapor
            "", "", "", "", "",
            completionDate.toLocaleString('id-ID'), // 20: Tgl Selesai
            "", "", "",
            rpt.toString(), // 24: RPT
            rct.toString(), // 25: RCT
            seededRandom(seededIndex++) > 0.5 ? "5" : "" // 26: Rating
          ]);
        }
      });
    });

    ulps.forEach((ulp) => {
      const officers = officersByUlp[ulp] || [];
      officers.forEach((officer) => {
        const poCount = Math.floor(seededRandom(seededIndex++) * 4);
        for (let i = 0; i < poCount; i++) {
          trackerId++;
          const isCctvUsed = seededRandom(seededIndex++) > 0.40;

          rawPoRows.push([
            trackerId.toString(),
            new Date(start.getTime() + seededRandom(seededIndex++) * diffTime).toLocaleString('id-ID'),
            ulp,
            officer.name,
            isCctvUsed ? "CCTV YA" : "TIDAK PAKAI CCTV",
            "PENDING"
          ]);
        }
      });
    });

    const woHeaders = [
      "No", "UID/UIW", "UP3", "Posko", "Sumber Lapor", "Create By", "Dispacth By", "Dispacth Time", 
      "User Regu", "Nama Regu", "Nama Petugas", "Shift", "Check In Petugas", "No Laporan", "Tgl Lapor", 
      "Tgl Penugasan Regu", "Tgl Dalam Perjalanan", "Tgl Pengerjaan", "Tgl Nyala Sementara", "Tgl Nyala", 
      "Tgl Selesai", "Durasi Perjalanan", "Durasi WO", "Check Out Petugas", "RPT", "RCT", "Rating"
    ];

    const poHeaders = ["No", "UID/UIW", "UP3", "Posko", "No Tugas", "Jenis Penugasan", "Keterangan", "Petugas Catat", "Nama Regu", "No Referensi", "Personil Yantek", "Shif", "Check In Petugas", "Tgl Catat", "Tgl Pengerjaan", "Tgl Nyala Sementara", "Tgl Nyala", "Tgl Selesai", "Durasi WO Penugasan Khusus", "Check Out Petugas", "Status", "Selesai", "Keterangan Selesai", "", "CCTV", "TGL"];

    const mockReguSet = new Map<string, string>();
    const mockReguRows: any[][] = [["id", "name", "poskoid"]];
    const mockPetugasRows: any[][] = [["id", "name", "ulpId", "reguId"]];
    let rCounter = 1;
    let pCounter = 1;
    ulps.forEach((ulp, uIdx) => {
      (officersByUlp[ulp] || []).forEach(off => {
        const rk = `${ulp}__${off.regu}`;
        if (!mockReguSet.has(rk)) {
          const rid = `R${rCounter++}`;
          mockReguSet.set(rk, rid);
          mockReguRows.push([rid, off.regu, `p${uIdx + 1}`]);
        }
        mockPetugasRows.push([`k${pCounter++}`, off.name, `u${uIdx + 1}`, mockReguSet.get(rk)!]);
      });
    });

    return this.compileDashboardDataFromRaw(rawWoRows, rawPoRows, [["Timestamp", "NOMOR WO YANTEK DENGAN CCTV", "POSKO ULP", "USER REGU", "TANGGAL WO", "Anomali", "KETERANGAN ANOMALI"]], startDateStr, endDateStr, selectedUlp, undefined, mockReguRows, mockPetugasRows);
  }
}
