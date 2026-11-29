import express from "express";
import path from "path";
import fs from "fs";
import os from "os";
import crypto from "crypto";
import zlib from "zlib";
import { createServer as createViteServer } from "vite";
import { createClient } from "@supabase/supabase-js";

const PAGE_SIZE = 30000;
const DYNAMIC_SHEET_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes fresh TTL for WO, PO, ANOMALI, VCC_DATA
const MASTER_SHEET_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes fresh TTL for REGU, PETUGAS
const STALE_GRACE_MS = 60 * 60 * 1000; // Serve stale cache immediately up to 1h while revalidating in background
const UPSTREAM_MIN_GAP_MS = 450; // Pace upstream Google Sheets requests to avoid burst 429s
const DEFAULT_429_COOLDOWN_MS = 30 * 1000;
const DISK_CACHE_DIR = path.join(os.tmpdir(), "yandal-sheets-cache");

interface SheetCacheEntry {
  csvText: string;
  recordOffsets: Int32Array | null;
  gzipBuf?: Buffer;
  fetchedAt: number;
  etag: string;
}

const sheetCache = new Map<string, SheetCacheEntry>();
const inFlightSheetFetches = new Map<string, Promise<SheetCacheEntry>>();
let upstreamQueueTail: Promise<void> = Promise.resolve();
let lastUpstreamRequestAt = 0;
let rateLimitedUntil = 0;

function makeEtag(fetchedAt: number, length: number): string {
  return `W/"${fetchedAt}-${length}"`;
}

function getEntryRecordOffsets(entry: SheetCacheEntry): Int32Array {
  if (!entry.recordOffsets) {
    entry.recordOffsets = indexCsvRecordOffsets(entry.csvText);
  }
  return entry.recordOffsets;
}

function getEntryGzip(entry: SheetCacheEntry): Buffer {
  if (!entry.gzipBuf) {
    entry.gzipBuf = zlib.gzipSync(Buffer.from(entry.csvText, "utf8"), { level: 6 });
  }
  return entry.gzipBuf;
}

function getCacheTtlForSheet(sheetName?: string): number {
  const upper = String(sheetName || "").trim().toUpperCase();
  if (upper === "REGU" || upper === "PETUGAS") {
    return MASTER_SHEET_CACHE_TTL_MS;
  }
  return DYNAMIC_SHEET_CACHE_TTL_MS;
}

function getDiskCachePaths(targetUrl: string): { csvPath: string; metaPath: string } {
  const hash = crypto.createHash("sha256").update(targetUrl).digest("hex").slice(0, 24);
  return {
    csvPath: path.join(DISK_CACHE_DIR, `${hash}.csv`),
    metaPath: path.join(DISK_CACHE_DIR, `${hash}.meta.json`),
  };
}

function readDiskCache(targetUrl: string): SheetCacheEntry | null {
  try {
    const { csvPath, metaPath } = getDiskCachePaths(targetUrl);
    if (!fs.existsSync(csvPath)) return null;
    const csvText = fs.readFileSync(csvPath, "utf8");
    if (!csvText || csvText.trimStart().startsWith("<")) return null;
    let fetchedAt = fs.statSync(csvPath).mtimeMs;
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (typeof meta?.fetchedAt === "number") fetchedAt = meta.fetchedAt;
      } catch {}
    }
    const entry: SheetCacheEntry = {
      csvText,
      recordOffsets: null,
      fetchedAt,
      etag: makeEtag(fetchedAt, csvText.length),
    };
    sheetCache.set(targetUrl, entry);
    return entry;
  } catch {
    return null;
  }
}

function writeDiskCache(targetUrl: string, entry: SheetCacheEntry): void {
  try {
    if (!fs.existsSync(DISK_CACHE_DIR)) {
      fs.mkdirSync(DISK_CACHE_DIR, { recursive: true });
    }
    const { csvPath, metaPath } = getDiskCachePaths(targetUrl);
    fs.writeFileSync(csvPath, entry.csvText, "utf8");
    fs.writeFileSync(metaPath, JSON.stringify({ fetchedAt: entry.fetchedAt }), "utf8");
  } catch (err) {
    console.warn("Failed writing disk sheet cache:", err);
  }
}

async function waitForUpstreamSlot(): Promise<void> {
  const prev = upstreamQueueTail;
  let release!: () => void;
  upstreamQueueTail = new Promise<void>(resolve => {
    release = resolve;
  });
  await prev;
  try {
    const waitMs = Math.max(0, UPSTREAM_MIN_GAP_MS - (Date.now() - lastUpstreamRequestAt));
    if (waitMs > 0) {
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
    lastUpstreamRequestAt = Date.now();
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

class UpstreamHttpError extends Error {
  status: number;
  retryAfterSec?: number;
  constructor(message: string, status: number, retryAfterSec?: number) {
    super(message);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

async function fetchUpstreamSheetWithRetries(targetUrl: string, hasStaleCache: boolean): Promise<SheetCacheEntry> {
  const maxAttempts = hasStaleCache ? 1 : 2;
  let lastError: any = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await waitForUpstreamSlot();

    if (Date.now() < rateLimitedUntil) {
      const waitSec = Math.ceil((rateLimitedUntil - Date.now()) / 1000);
      throw new UpstreamHttpError(`Rate limit cooldown active (${waitSec}s remaining)`, 429, waitSec);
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
          rateLimitedUntil = Date.now() + cooldownMs;
          lastError = new UpstreamHttpError(`HTTP status 429`, 429, Math.ceil(cooldownMs / 1000));
          break; // Never hammer Google immediately after a 429
        }
        lastError = new UpstreamHttpError(`HTTP status ${response.status}`, response.status);
      } else {
        const contentType = String(response.headers.get("content-type") || "").toLowerCase();
        bodyTimer = setTimeout(() => controller.abort(), 65000);
        const csvText = await response.text();
        if (bodyTimer) {
          clearTimeout(bodyTimer);
          bodyTimer = null;
        }
        if (contentType.includes("text/html") || csvText.trimStart().startsWith("<!DOCTYPE html") || csvText.trimStart().startsWith("<html")) {
          lastError = new Error("Upstream returned HTML instead of CSV");
        } else {
          const fetchedAt = Date.now();
          const entry: SheetCacheEntry = {
            csvText,
            recordOffsets: null,
            fetchedAt,
            etag: makeEtag(fetchedAt, csvText.length),
          };
          writeDiskCache(targetUrl, entry);
          return entry;
        }
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || controller.signal.aborted) {
        lastError = new UpstreamHttpError("Upstream Google Sheets request timed out", 504);
        break;
      } else {
        lastError = err;
      }
    } finally {
      if (headerTimer) clearTimeout(headerTimer);
      if (bodyTimer) clearTimeout(bodyTimer);
    }

    if (attempt < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, 1500 * attempt));
    }
  }

  throw lastError || new Error("Failed fetching sheets after multiple attempts");
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Create folder for local uploads
  const uploadsDir = path.join(process.cwd(), "uploads");
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  // Serve uploads folder as static
  app.use("/uploads", express.static(uploadsDir));

  // API router/routes FIRST
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  // Google Sheets CORS Bypass Proxy with caching, disk fallback, deduplication, upstream pacing, ETag 304, and safe CSV pagination
  app.get("/api/sheets", async (req, res) => {
    const sheetName = req.query.sheetName as string;
    const customUrl = req.query.customUrl as string;
    const paged = req.query.paged === "1";
    const forceRefresh = req.query.forceRefresh === "1";
    const page = Math.max(0, parseInt(String(req.query.page || "0"), 10) || 0);

    let targetUrl = "";
    if (customUrl) {
      targetUrl = customUrl;
    } else if (sheetName) {
      const spreadsheetId = "1lMwrFdf-VKmmWWZ_UU_XGkvhUWvH-t16ZL4lSjDbPRU";
      targetUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetName)}`;
    } else {
      res.status(400).json({ error: "Missing sheetName or customUrl parameter" });
      return;
    }

    const sendEntry = (entry: SheetCacheEntry, isStale = false, cacheStatus: "HIT" | "STALE" | "MISS" = isStale ? "STALE" : "HIT") => {
      const etag = paged ? `W/"${entry.fetchedAt}-${entry.csvText.length}-p${page}"` : entry.etag;
      const ifNoneMatch = req.headers["if-none-match"];
      res.setHeader("ETag", etag);
      res.setHeader("X-Cache-Status", cacheStatus);
      res.setHeader("X-Sheet-Fetched-At", String(entry.fetchedAt));
      res.setHeader(
        "Cache-Control",
        forceRefresh ? "no-store" : (isStale ? "no-cache" : "public, max-age=60, stale-while-revalidate=300")
      );
      res.setHeader("Access-Control-Expose-Headers", "X-Total-Pages, ETag, X-Sheet-Fetched-At, X-Cache-Status");

      if (!forceRefresh && ifNoneMatch && ifNoneMatch === etag) {
        res.status(304).end();
        return;
      }

      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Vary", "Accept-Encoding");
      const acceptEncoding = String(req.headers["accept-encoding"] || "").toLowerCase();
      const canGzip = acceptEncoding.includes("gzip");

      if (paged) {
        const offsets = getEntryRecordOffsets(entry);
        const pageSlice = buildCsvPageFromOffsets(entry.csvText, offsets, page, PAGE_SIZE);
        if (pageSlice) {
          res.setHeader("X-Total-Pages", String(pageSlice.totalPages));
          const pageCsv = pageSlice.body;
          if (canGzip && pageCsv.length >= 16384) {
            res.setHeader("Content-Encoding", "gzip");
            res.send(zlib.gzipSync(Buffer.from(pageCsv, "utf8"), { level: 5 }));
            return;
          }
          res.send(pageCsv);
          return;
        }
      }

      if (canGzip && entry.csvText.length >= 16384) {
        res.setHeader("Content-Encoding", "gzip");
        res.send(getEntryGzip(entry));
        return;
      }
      res.send(entry.csvText);
    };

    const getOrStartFetch = (hasStale: boolean) => {
      let fetchPromise = inFlightSheetFetches.get(targetUrl);
      if (!fetchPromise) {
        fetchPromise = fetchUpstreamSheetWithRetries(targetUrl, hasStale)
          .then((freshEntry) => {
            sheetCache.set(targetUrl, freshEntry);
            return freshEntry;
          })
          .finally(() => {
            inFlightSheetFetches.delete(targetUrl);
          });
        inFlightSheetFetches.set(targetUrl, fetchPromise);
      }
      return fetchPromise;
    };

    const ttlMs = getCacheTtlForSheet(sheetName);
    const cached = sheetCache.get(targetUrl) || readDiskCache(targetUrl);
    const cacheAgeMs = cached ? Date.now() - cached.fetchedAt : Infinity;

    if (!forceRefresh && cached && cacheAgeMs < ttlMs) {
      sendEntry(cached, false, "HIT");
      return;
    }

    // True Stale-While-Revalidate: serve cached data immediately within grace window & refresh in background
    if (!forceRefresh && cached && cacheAgeMs < STALE_GRACE_MS) {
      if (Date.now() >= rateLimitedUntil) {
        getOrStartFetch(true).catch((err) => {
          console.warn(`Background revalidation failed for ${sheetName || customUrl}:`, err?.message || err);
        });
      }
      sendEntry(cached, true, "STALE");
      return;
    }

    if (Date.now() < rateLimitedUntil) {
      if (cached) {
        sendEntry(cached, true, "STALE");
        return;
      }
      const retrySec = Math.max(1, Math.ceil((rateLimitedUntil - Date.now()) / 1000));
      res.setHeader("Retry-After", String(retrySec));
      res.status(429).json({ error: `Google Sheets rate limit active, retry after ${retrySec}s`, retryAfter: retrySec });
      return;
    }

    try {
      const freshEntry = await getOrStartFetch(Boolean(cached));
      sendEntry(freshEntry, false, "MISS");
    } catch (err: any) {
      if (cached) {
        console.warn(`Serving stale cached sheet data for ${sheetName || customUrl} (${err?.message || err})`);
        sendEntry(cached, true, "STALE");
        return;
      }
      const status = err instanceof UpstreamHttpError && (err.status === 429 || err.status === 504) ? err.status : 500;
      if (status === 429) {
        const retrySec = err.retryAfterSec || 30;
        res.setHeader("Retry-After", String(retrySec));
      }
      res.status(status).json({ error: err?.message || "Internal server error fetching sheets" });
    }
  });

  // Google Apps Script Proxy to prevent CORS/fetch problems on any browser
  app.post("/api/gas-proxy", express.text({ limit: "15mb", type: "*/*" }), async (req, res) => {
    try {
      const gasUrl = req.query.gasUrl as string;
      if (!gasUrl) {
        res.status(400).json({ error: "Missing gasUrl parameter" });
        return;
      }

      // Proxy request to the actual Google Apps Script Web App
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 30000); // 30s timeout for file upload

      let response = await fetch(gasUrl, {
        method: "POST",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "Content-Type": "text/plain;charset=utf-8",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
        },
        body: req.body
      });

      // Follow redirect manually if 3xx status returned (common with GAS 302 redirects)
      if (response.status >= 300 && response.status < 400) {
        const redirectUrl = response.headers.get("Location");
        if (redirectUrl) {
          response = await fetch(redirectUrl, {
            method: "GET",
            signal: controller.signal,
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
            }
          });
        }
      }
      clearTimeout(timeoutId);

      if (!response.ok) {
        res.status(response.status).json({ error: `GAS server returned status ${response.status}` });
        return;
      }

      const responseText = await response.text();
      res.setHeader("Content-Type", "application/json");
      res.send(responseText);
    } catch (err: any) {
      console.error("GAS proxy error:", err);
      res.status(500).json({ error: err.message || "Internal server error proxying to Google Apps Script" });
    }
  });

  // Native Direct Server File Upload (100% Instant & No Configuration Needed)
  app.post("/api/upload-native", express.json({ limit: "15mb" }), async (req, res) => {
    try {
      const { base64, fileName, noTugas, evidenIdx } = req.body;
      if (!base64 || !fileName) {
        res.status(400).json({ error: "Missing base64 or fileName" });
        return;
      }

      // Decompose base64 data url
      let buffer: Buffer;
      const matches = base64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
      if (matches && matches.length === 3) {
        buffer = Buffer.from(matches[2], "base64");
      } else {
        const cleanBase64 = base64.includes(",") ? base64.split(",")[1] : base64;
        buffer = Buffer.from(cleanBase64, "base64");
      }

      // Guarantee uploads directory exists
      if (!fs.existsSync(uploadsDir)) {
        fs.mkdirSync(uploadsDir, { recursive: true });
      }

      // Write file to path
      const filePath = path.join(uploadsDir, fileName);
      fs.writeFileSync(filePath, buffer);

      // Construct absolute public link so that google spreadsheets or external can view
      const protocol = req.headers["x-forwarded-proto"] || req.protocol || "http";
      const host = req.get("host") || "localhost:3000";
      // Ensure we use https if forwarded proto is https, or if running in cloud environment
      const cleanProtocol = (req.headers["x-forwarded-proto"] || (host.includes(".run.app") ? "https" : protocol));
      const fileUrl = `${cleanProtocol}://${host}/uploads/${fileName}`;

      res.json({
        success: true,
        url: fileUrl,
        fileName: fileName,
        message: "File berhasil disimpan langsung di server portal!"
      });
    } catch (err: any) {
      console.error("Native server upload error:", err);
      res.status(500).json({ error: err.message || "Gagal menyimpan file di server" });
    }
  });

  // Supabase Storage Upload (Lazy checks to avoid crashing on missing credentials at startup)
  app.post("/api/upload-supabase", express.json({ limit: "15mb" }), async (req, res) => {
    try {
      const { base64, fileName, noTugas, evidenIdx } = req.body;
      if (!base64 || !fileName) {
        res.status(400).json({ error: "Missing base64 or fileName" });
        return;
      }

      // Decompose base64 data url
      let buffer: Buffer;
      let contentType = "image/jpeg";
      const matches = base64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
      if (matches && matches.length === 3) {
        buffer = Buffer.from(matches[2], "base64");
        contentType = matches[1];
      } else {
        const cleanBase64 = base64.includes(",") ? base64.split(",")[1] : base64;
        buffer = Buffer.from(cleanBase64, "base64");
      }

      // Retrieve credentials
      const supabaseUrl = process.env.SUPABASE_URL || "https://bicyhoavntfuwaesqwwf.supabase.co";
      const supabaseKey = process.env.SUPABASE_KEY;

      if (!supabaseKey) {
        res.status(400).json({
          error: "Koneksi Supabase Gagal: Variabel 'SUPABASE_KEY' belum dikonfigurasi di server backend. Hubungi Admin atau tambahkan di daftar Environment Variables."
        });
        return;
      }

      // Lazy instantiate Supabase client
      const supabase = createClient(supabaseUrl, supabaseKey);

      // Upload to target bucket: EVIDEN
      const { data, error } = await supabase.storage
        .from("EVIDEN")
        .upload(fileName, buffer, {
          contentType: contentType,
          upsert: true
        });

      if (error) {
        console.error("Supabase Storage API upload error:", error);
        let errorMsg = `Kesalahan saat upload ke Supabase: ${error.message}`;
        if (error.message.includes("row-level security policy") || error.message.includes("RLS")) {
          errorMsg = `Kendala RLS (Row-Level Security): Folder atau Bucket 'EVIDEN' di Supabase Anda mewajibkan rincian kebijakan keamanan tambahan untuk dapat menerima unggahan.\n\n` +
            `SOLUSI SINGKAT:\n` +
            `Jalankan kode SQL berikut di menu 'SQL Editor' pada Dashboard Supabase Anda:\n\n` +
            `-- 1. Berikan Akses INSERT\n` +
            `CREATE POLICY "Buka Upload EVIDEN" ON storage.objects FOR INSERT TO public WITH CHECK (bucket_id = 'EVIDEN');\n\n` +
            `-- 2. Berikan Akses SELECT (Supaya Foto Bisa Terbuka)\n` +
            `CREATE POLICY "Buka Baca EVIDEN" ON storage.objects FOR SELECT TO public USING (bucket_id = 'EVIDEN');\n\n` +
            `Atau, buka tab 'Storage' -> Klik kanan di Bucket 'EVIDEN' -> 'Bucket Settings' -> Ubah status Bucket menjadi 'Public', lalu klik Save.`;
        }
        res.status(500).json({ error: errorMsg });
        return;
      }

      // Resolve public URL
      const { data: publicUrlData } = supabase.storage
        .from("EVIDEN")
        .getPublicUrl(fileName);

      if (!publicUrlData || !publicUrlData.publicUrl) {
        res.status(500).json({ error: "Gagal mengambil URL publik dari Storage Supabase." });
        return;
      }

      res.json({
        success: true,
        url: publicUrlData.publicUrl,
        fileName: fileName,
        message: "Foto berhasil diamankan di Supabase Storage (Bucket: EVIDEN)!"
      });
    } catch (err: any) {
      console.error("Supabase endpoint master error:", err);
      res.status(500).json({ error: err.message || "Gagal memproses unggahan ke Storage Supabase" });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*all", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();
