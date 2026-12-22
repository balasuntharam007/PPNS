// Unified database layer supporting:
//   1) Cloud Firestore (Firebase v10 Modular SDK via CDN) when configured
//   2) Local browser storage (localStorage) fallback when Firebase is not yet configured
//
// Firestore collections used:
//   - items/{itemId}          -> Food menu master list (purchase & selling prices)
//   - daily_logs/{YYYY-MM-DD} -> Daily purchase qty, sold parcels, expenses, notes
//   - settings/shop           -> Shop name, currency, UI preferences

import { DEFAULT_FIREBASE_CONFIG } from './firebase-config.js';
import { DEFAULT_SETTINGS, SEED_ITEMS } from './seed-data.js';

const STORAGE_KEYS = {
  items: 'foodshop_items_v1',
  logs: 'foodshop_daily_logs_v1',
  settings: 'foodshop_settings_v1',
  firebaseConfig: 'foodshop_firebase_config_v1',
};

const FIREBASE_VERSION = '10.12.5';

function safeParse(json, fallback) {
  try {
    return json ? JSON.parse(json) : fallback;
  } catch {
    return fallback;
  }
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function isConfigValid(cfg) {
  return Boolean(cfg && typeof cfg === 'object' && cfg.apiKey && cfg.projectId && cfg.appId);
}

export function getSavedFirebaseConfig() {
  const fromStorage = safeParse(localStorage.getItem(STORAGE_KEYS.firebaseConfig), null);
  if (isConfigValid(fromStorage)) return fromStorage;
  if (isConfigValid(DEFAULT_FIREBASE_CONFIG)) return DEFAULT_FIREBASE_CONFIG;
  return null;
}

export function saveFirebaseConfig(cfg) {
  if (!cfg) {
    localStorage.removeItem(STORAGE_KEYS.firebaseConfig);
    return;
  }
  localStorage.setItem(STORAGE_KEYS.firebaseConfig, JSON.stringify(cfg));
}

export function clearSavedFirebaseConfig() {
  localStorage.removeItem(STORAGE_KEYS.firebaseConfig);
}

class ShopDatabase {
  constructor() {
    this.mode = 'local'; // 'firebase' | 'local'
    this.projectId = null;
    this.lastError = null;
    this.fb = null; // { app, db, firestore }
  }

  async init() {
    this.lastError = null;
    const cfg = getSavedFirebaseConfig();

    if (!cfg) {
      this.mode = 'local';
      this.projectId = null;
      this._ensureLocalSeed();
      return { mode: 'local', projectId: null };
    }

    try {
      await this._connectFirebase(cfg);
      this.mode = 'firebase';
      this.projectId = cfg.projectId;
      await this._ensureFirebaseSeed();
      return { mode: 'firebase', projectId: cfg.projectId };
    } catch (err) {
      console.warn('Firebase connection failed; falling back to Local Mode:', err);
      this.mode = 'local';
      this.projectId = null;
      this.lastError = this._friendlyError(err);
      this._ensureLocalSeed();
      return { mode: 'local', projectId: null, error: this.lastError };
    }
  }

  _friendlyError(err) {
    const code = err?.code || '';
    const msg = err?.message || String(err);
    if (code === 'permission-denied' || msg.includes('Missing or insufficient permissions')) {
      return 'Firestore permission denied. Check your firestore.rules or enable Test Mode in Firebase Console.';
    }
    if (code === 'unavailable' || msg.includes('offline')) {
      return 'Could not reach Firebase Cloud Firestore. Check your internet connection.';
    }
    return msg;
  }

  async _connectFirebase(cfg) {
    const appMod = await import(
      `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`
    );
    const fsMod = await import(
      `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-firestore.js`
    );

    const existingApps = appMod.getApps();
    const appName = `foodshop-${cfg.projectId}`;
    let app = existingApps.find((a) => a.name === appName);
    if (!app) {
      app = appMod.initializeApp(cfg, appName);
    }

    const db = fsMod.getFirestore(app);
    // Quick connectivity & rule check by reading settings/shop
    const ref = fsMod.doc(db, 'settings', 'shop');
    await fsMod.getDoc(ref);

    this.fb = { app, db, fs: fsMod };
  }

  async testConnection(cfg) {
    if (!isConfigValid(cfg)) {
      throw new Error('Config must include at least apiKey, projectId, and appId.');
    }
    const appMod = await import(
      `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`
    );
    const fsMod = await import(
      `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-firestore.js`
    );
    const appName = `foodshop-test-${Date.now()}`;
    const app = appMod.initializeApp(cfg, appName);
    try {
      const db = fsMod.getFirestore(app);
      await fsMod.getDoc(fsMod.doc(db, 'settings', 'shop'));
      return true;
    } finally {
      await appMod.deleteApp(app).catch(() => {});
    }
  }

  // -------------------- Local Helpers --------------------

  _ensureLocalSeed() {
    const items = safeParse(localStorage.getItem(STORAGE_KEYS.items), null);
    if (!Array.isArray(items) || items.length === 0) {
      localStorage.setItem(STORAGE_KEYS.items, JSON.stringify(SEED_ITEMS));
    }
    const settings = safeParse(localStorage.getItem(STORAGE_KEYS.settings), null);
    if (!settings) {
      localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify(DEFAULT_SETTINGS));
    }
    const logs = safeParse(localStorage.getItem(STORAGE_KEYS.logs), null);
    if (!logs || typeof logs !== 'object') {
      localStorage.setItem(STORAGE_KEYS.logs, JSON.stringify({}));
    }
  }

  _readLocalItems() {
    this._ensureLocalSeed();
    return safeParse(localStorage.getItem(STORAGE_KEYS.items), []);
  }

  _writeLocalItems(items) {
    localStorage.setItem(STORAGE_KEYS.items, JSON.stringify(items));
  }

  _readLocalLogsMap() {
    this._ensureLocalSeed();
    return safeParse(localStorage.getItem(STORAGE_KEYS.logs), {});
  }

  _writeLocalLogsMap(logsMap) {
    localStorage.setItem(STORAGE_KEYS.logs, JSON.stringify(logsMap));
  }

  _readLocalSettings() {
    this._ensureLocalSeed();
    return { ...DEFAULT_SETTINGS, ...safeParse(localStorage.getItem(STORAGE_KEYS.settings), {}) };
  }

  _writeLocalSettings(settings) {
    localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify(settings));
  }

  // -------------------- Firebase Seed --------------------

  async _ensureFirebaseSeed() {
    const { db, fs } = this.fb;
    const snap = await fs.getDocs(fs.collection(db, 'items'));
    if (snap.empty) {
      const batch = fs.writeBatch(db);
      for (const item of SEED_ITEMS) {
        batch.set(fs.doc(db, 'items', item.id), {
          ...item,
          updatedAt: new Date().toISOString(),
        });
      }
      batch.set(
        fs.doc(db, 'settings', 'shop'),
        { ...DEFAULT_SETTINGS, updatedAt: new Date().toISOString() },
        { merge: true }
      );
      await batch.commit();
    }
  }

  // -------------------- Settings --------------------

  async getSettings() {
    if (this.mode === 'firebase') {
      const { db, fs } = this.fb;
      const snap = await fs.getDoc(fs.doc(db, 'settings', 'shop'));
      if (snap.exists()) {
        return { ...DEFAULT_SETTINGS, ...snap.data() };
      }
      return { ...DEFAULT_SETTINGS };
    }
    return this._readLocalSettings();
  }

  async saveSettings(settings) {
    const payload = {
      ...DEFAULT_SETTINGS,
      ...settings,
      updatedAt: new Date().toISOString(),
    };
    // Always keep a local copy for instant startup
    this._writeLocalSettings(payload);
    if (this.mode === 'firebase') {
      const { db, fs } = this.fb;
      await fs.setDoc(fs.doc(db, 'settings', 'shop'), payload, { merge: true });
    }
    return payload;
  }

  // -------------------- Items CRUD --------------------

  async getItems() {
    let items = [];
    if (this.mode === 'firebase') {
      const { db, fs } = this.fb;
      const snap = await fs.getDocs(fs.collection(db, 'items'));
      items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    } else {
      items = this._readLocalItems();
    }
    return items.sort((a, b) => (a.sortOrder ?? 999) - (b.sortOrder ?? 999));
  }

  async saveItem(item) {
    const payload = {
      ...item,
      purchaseUnitPrice: Number(item.purchaseUnitPrice) || 0,
      parcelQty: Math.max(1, Number(item.parcelQty) || 1),
      parcelSellPrice: Number(item.parcelSellPrice) || 0,
      sortOrder: Number(item.sortOrder) || 999,
      active: item.active !== false,
      updatedAt: new Date().toISOString(),
    };

    if (this.mode === 'firebase') {
      const { db, fs } = this.fb;
      await fs.setDoc(fs.doc(db, 'items', payload.id), payload, { merge: true });
    } else {
      const list = this._readLocalItems();
      const idx = list.findIndex((i) => i.id === payload.id);
      if (idx >= 0) list[idx] = { ...list[idx], ...payload };
      else list.push(payload);
      this._writeLocalItems(list);
    }
    return payload;
  }

  async deleteItem(itemId) {
    if (this.mode === 'firebase') {
      const { db, fs } = this.fb;
      await fs.deleteDoc(fs.doc(db, 'items', itemId));
    } else {
      const list = this._readLocalItems().filter((i) => i.id !== itemId);
      this._writeLocalItems(list);
    }
  }

  async resetItemsToSeed() {
    const now = new Date().toISOString();
    if (this.mode === 'firebase') {
      const { db, fs } = this.fb;
      const existing = await fs.getDocs(fs.collection(db, 'items'));
      const batch = fs.writeBatch(db);
      existing.forEach((docSnap) => batch.delete(docSnap.ref));
      for (const item of SEED_ITEMS) {
        batch.set(fs.doc(db, 'items', item.id), { ...item, updatedAt: now });
      }
      await batch.commit();
    } else {
      this._writeLocalItems(clone(SEED_ITEMS));
    }
    return clone(SEED_ITEMS);
  }

  // -------------------- Daily Logs CRUD --------------------

  async getDailyLog(dateStr) {
    if (this.mode === 'firebase') {
      const { db, fs } = this.fb;
      const snap = await fs.getDoc(fs.doc(db, 'daily_logs', dateStr));
      return snap.exists() ? { date: dateStr, ...snap.data() } : null;
    }
    const map = this._readLocalLogsMap();
    return map[dateStr] ? { date: dateStr, ...map[dateStr] } : null;
  }

  async getAllLogs() {
    if (this.mode === 'firebase') {
      const { db, fs } = this.fb;
      const snap = await fs.getDocs(fs.collection(db, 'daily_logs'));
      return snap.docs
        .map((d) => ({ date: d.id, ...d.data() }))
        .sort((a, b) => a.date.localeCompare(b.date));
    }
    const map = this._readLocalLogsMap();
    return Object.entries(map)
      .map(([date, data]) => ({ date, ...data }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  async saveDailyLog(dateStr, logData) {
    const payload = {
      date: dateStr,
      entries: Array.isArray(logData.entries) ? logData.entries : [],
      expenses: Array.isArray(logData.expenses) ? logData.expenses : [],
      notes: String(logData.notes || ''),
      updatedAt: new Date().toISOString(),
    };

    if (this.mode === 'firebase') {
      const { db, fs } = this.fb;
      await fs.setDoc(fs.doc(db, 'daily_logs', dateStr), payload);
    } else {
      const map = this._readLocalLogsMap();
      map[dateStr] = payload;
      this._writeLocalLogsMap(map);
    }
    return payload;
  }

  async deleteDailyLog(dateStr) {
    if (this.mode === 'firebase') {
      const { db, fs } = this.fb;
      await fs.deleteDoc(fs.doc(db, 'daily_logs', dateStr));
    } else {
      const map = this._readLocalLogsMap();
      delete map[dateStr];
      this._writeLocalLogsMap(map);
    }
  }

  // -------------------- Sync & Backup Helpers --------------------

  async pushLocalToFirebase() {
    if (this.mode !== 'firebase') {
      throw new Error('Connect to Firebase Firestore first.');
    }
    const { db, fs } = this.fb;
    const localItems = this._readLocalItems();
    const localLogs = this._readLocalLogsMap();
    const localSettings = this._readLocalSettings();

    const batch = fs.writeBatch(db);
    let count = 0;

    batch.set(
      fs.doc(db, 'settings', 'shop'),
      { ...localSettings, updatedAt: new Date().toISOString() },
      { merge: true }
    );
    count++;

    for (const item of localItems) {
      batch.set(fs.doc(db, 'items', item.id), {
        ...item,
        updatedAt: new Date().toISOString(),
      });
      count++;
    }

    const logEntries = Object.entries(localLogs);
    // Keep batch safely under Firestore's 500-op limit
    if (count + logEntries.length <= 450) {
      for (const [dateStr, logData] of logEntries) {
        batch.set(fs.doc(db, 'daily_logs', dateStr), {
          ...logData,
          date: dateStr,
          updatedAt: logData.updatedAt || new Date().toISOString(),
        });
      }
      await batch.commit();
    } else {
      await batch.commit();
      for (let i = 0; i < logEntries.length; i += 400) {
        const chunk = logEntries.slice(i, i + 400);
        const logBatch = fs.writeBatch(db);
        for (const [dateStr, logData] of chunk) {
          logBatch.set(fs.doc(db, 'daily_logs', dateStr), {
            ...logData,
            date: dateStr,
            updatedAt: logData.updatedAt || new Date().toISOString(),
          });
        }
        await logBatch.commit();
      }
    }

    return { itemsSynced: localItems.length, logsSynced: logEntries.length };
  }

  async exportBackup() {
    const [settings, items, logs] = await Promise.all([
      this.getSettings(),
      this.getItems(),
      this.getAllLogs(),
    ]);
    return {
      app: 'food-shop-profit-tracker',
      version: 1,
      exportedAt: new Date().toISOString(),
      mode: this.mode,
      settings,
      items,
      logs,
    };
  }

  async importBackup(data) {
    if (!data || !Array.isArray(data.items) || !Array.isArray(data.logs)) {
      throw new Error('Invalid backup file format.');
    }
    if (data.settings) {
      await this.saveSettings(data.settings);
    }
    for (const item of data.items) {
      if (item.id && item.name) {
        await this.saveItem(item);
      }
    }
    for (const log of data.logs) {
      if (log.date) {
        await this.saveDailyLog(log.date, log);
      }
    }
    return { itemsImported: data.items.length, logsImported: data.logs.length };
  }
}

export const shopDB = new ShopDatabase();
