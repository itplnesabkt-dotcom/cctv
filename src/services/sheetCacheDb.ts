export interface StoredSheetCache {
  sheetName: string;
  csvText?: string;
  rows?: any[][];
  etag: string;
  fetchedAt: number;
}

export interface StoredSheetMeta {
  sheetName: string;
  etag: string;
  fetchedAt: number;
}

const DB_NAME = 'yandal_sheets_cache_v1';
const DB_VERSION = 2;
const STORE_NAME = 'sheets';
const META_STORE_NAME = 'sheet_meta';

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (dbPromise) {
    return dbPromise;
  }

  dbPromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'sheetName' });
        }
        if (!db.objectStoreNames.contains(META_STORE_NAME)) {
          db.createObjectStore(META_STORE_NAME, { keyPath: 'sheetName' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  return dbPromise;
}

export async function getAllStoredSheets(): Promise<StoredSheetCache[]> {
  const db = await openDb();
  if (!db) return [];

  return new Promise((resolve) => {
    try {
      const hasMetaStore = db.objectStoreNames.contains(META_STORE_NAME);
      const stores = hasMetaStore ? [STORE_NAME, META_STORE_NAME] : [STORE_NAME];
      const tx = db.transaction(stores, 'readonly');
      const reqSheets = tx.objectStore(STORE_NAME).getAll();
      const reqMeta = hasMetaStore ? tx.objectStore(META_STORE_NAME).getAll() : null;

      let sheetList: StoredSheetCache[] = [];
      let metaList: StoredSheetMeta[] = [];

      reqSheets.onsuccess = () => {
        sheetList = Array.isArray(reqSheets.result) ? reqSheets.result : [];
      };
      if (reqMeta) {
        reqMeta.onsuccess = () => {
          metaList = Array.isArray(reqMeta.result) ? reqMeta.result : [];
        };
      }

      tx.oncomplete = () => {
        if (metaList.length > 0) {
          const metaMap = new Map<string, StoredSheetMeta>();
          for (const m of metaList) {
            if (m && m.sheetName) metaMap.set(m.sheetName, m);
          }
          for (const item of sheetList) {
            const meta = item?.sheetName ? metaMap.get(item.sheetName) : undefined;
            if (meta && meta.fetchedAt > (item.fetchedAt || 0)) {
              item.fetchedAt = meta.fetchedAt;
              if (meta.etag) item.etag = meta.etag;
            }
          }
        }
        resolve(sheetList);
      };
      tx.onerror = () => resolve([]);
      tx.onabort = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function putStoredSheet(entry: StoredSheetCache): Promise<void> {
  const db = await openDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const hasMetaStore = db.objectStoreNames.contains(META_STORE_NAME);
      const stores = hasMetaStore ? [STORE_NAME, META_STORE_NAME] : [STORE_NAME];
      const tx = db.transaction(stores, 'readwrite');
      tx.objectStore(STORE_NAME).put(entry);
      if (hasMetaStore) {
        tx.objectStore(META_STORE_NAME).put({
          sheetName: entry.sheetName,
          etag: entry.etag,
          fetchedAt: entry.fetchedAt,
        });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function touchStoredSheetMeta(sheetName: string, etag: string, fetchedAt: number): Promise<void> {
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(META_STORE_NAME)) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(META_STORE_NAME, 'readwrite');
      tx.objectStore(META_STORE_NAME).put({ sheetName, etag, fetchedAt });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
