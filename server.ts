import 'dotenv/config';
import { timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const PORT = Number(process.env.PORT) || 3000;
const API_TOKEN = process.env.TRACKER_API_TOKEN || '';

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb', strict: true }));

const DATA_DIR = path.resolve(__dirname, 'data');
const STORE_FILE = path.resolve(DATA_DIR, 'tracker_store.json');

interface TrackerStore {
  auth: { username: string; passwordHash: string };
  settings: {
    defaultMonthlyTarget: number;
    currency: string;
    rounding: string;
    formulaTotal: string;
    shifts: string[];
    columns: any[];
  };
  months: Record<string, any>;
  lastUpdated: string;
}

const DEFAULT_STORE: TrackerStore = {
  // The browser PIN is not server authentication. Never seed a usable credential.
  auth: { username: '', passwordHash: '' },
  settings: {
    defaultMonthlyTarget: 50000,
    currency: '₹',
    rounding: 'round',
    formulaTotal: 'zomato_only',
    shifts: ['0000-0200', '0800-0200', '0800-0000'],
    columns: [
      { id: 'sr', label: 'SR', visible: true, numeric: true },
      { id: 'date', label: 'DATE', visible: true, numeric: false },
      { id: 'shift1', label: '0000-0200', visible: true, numeric: false, isShift: 1 },
      { id: 'shift2', label: '0800-0200', visible: true, numeric: false, isShift: 2 },
      { id: 'shift3', label: '0800-0000', visible: true, numeric: false, isShift: 3 },
      { id: 'zomato', label: 'ZOMATO', visible: true, numeric: true, editable: true },
      { id: 'total', label: 'TOTAL', visible: true, numeric: true },
      { id: 'daily_tgt', label: 'DAILY TGT', visible: true, numeric: true },
      { id: 'diff_daily', label: 'DIFF DAILY', visible: true, numeric: true },
      { id: 'sst_tgt', label: 'SST TGT', visible: true, numeric: true },
      { id: 'sst_day', label: 'SST -+ DAY', visible: true, numeric: true },
      { id: 'diff', label: 'DIFF', visible: true, numeric: true },
    ],
  },
  months: {},
  lastUpdated: new Date().toISOString(),
};

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readStore(): TrackerStore {
  if (!fs.existsSync(STORE_FILE)) return structuredClone(DEFAULT_STORE);
  const parsed: unknown = JSON.parse(fs.readFileSync(STORE_FILE, 'utf-8'));
  if (!isRecord(parsed)) throw new Error('Tracker data file has an invalid format');
  return {
    ...structuredClone(DEFAULT_STORE),
    ...parsed,
    auth: { ...DEFAULT_STORE.auth, ...(isRecord(parsed.auth) ? parsed.auth : {}) },
    settings: { ...DEFAULT_STORE.settings, ...(isRecord(parsed.settings) ? parsed.settings : {}) },
    months: isRecord(parsed.months) ? parsed.months : {},
  } as TrackerStore;
}

function writeStore(store: TrackerStore): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  store.lastUpdated = new Date().toISOString();
  const tempFile = STORE_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tempFile, JSON.stringify(store, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tempFile, STORE_FILE);
}

function requireApiToken(req: Request, res: Response, next: NextFunction): void {
  if (API_TOKEN.length < 32) {
    res.status(503).json({ success: false, error: 'Server API is disabled. Configure TRACKER_API_TOKEN with 32+ characters.' });
    return;
  }
  const header = req.header('authorization') || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  const expectedBuffer = Buffer.from(API_TOKEN);
  const suppliedBuffer = Buffer.from(supplied);
  if (suppliedBuffer.length !== expectedBuffer.length || !timingSafeEqual(suppliedBuffer, expectedBuffer)) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return;
  }
  next();
}

function validMonthKey(key: string): boolean {
  const match = /^(\d{4})_(\d{1,2})$/.exec(key);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  return year >= 2000 && year <= 2100 && month >= 0 && month <= 11;
}

function validateMonthData(value: unknown): value is Record<string, any> {
  if (!isRecord(value) || !isRecord(value.days)) return false;
  if (value.monthlyTarget !== undefined &&
      (!Number.isFinite(Number(value.monthlyTarget)) || Number(value.monthlyTarget) < 0)) return false;
  return Object.entries(value.days).every(([day, entry]) => {
    const dayNumber = Number(day);
    if (!Number.isInteger(dayNumber) || dayNumber < 1 || dayNumber > 31 || !isRecord(entry)) return false;
    return entry.zomato === undefined ||
      (Number.isFinite(Number(entry.zomato)) && Number(entry.zomato) >= 0);
  });
}

if (!fs.existsSync(STORE_FILE)) writeStore(structuredClone(DEFAULT_STORE));

// Current frontend syncs through Google Apps Script; these legacy server APIs
// are opt-in and fail closed until a strong bearer token is configured.
app.use('/api', requireApiToken);

app.get('/api/sync', (_req, res, next) => {
  try {
    const store = readStore();
    // Do not expose credential fields in sync responses.
    res.json({ success: true, data: { settings: store.settings, months: store.months, lastUpdated: store.lastUpdated } });
  } catch (error) { next(error); }
});

app.post('/api/sync', (req, res, next) => {
  try {
    const body = req.body ?? {};
    if (body.settings !== undefined && !isRecord(body.settings)) {
      res.status(400).json({ success: false, error: 'settings must be an object' }); return;
    }
    if (body.months !== undefined && (!isRecord(body.months) ||
        !Object.entries(body.months).every(([key, value]) => validMonthKey(key) && validateMonthData(value)))) {
      res.status(400).json({ success: false, error: 'months contains invalid month data' }); return;
    }
    const store = readStore();
    if (body.settings) store.settings = { ...store.settings, ...body.settings };
    if (body.months) store.months = { ...store.months, ...body.months };
    writeStore(store);
    res.json({ success: true, lastUpdated: store.lastUpdated });
  } catch (error) { next(error); }
});

app.post('/api/month/:year/:month', (req, res, next) => {
  try {
    const key = req.params.year + '_' + req.params.month;
    if (!validMonthKey(key) || !validateMonthData(req.body)) {
      res.status(400).json({ success: false, error: 'Invalid year, month, or month data' }); return;
    }
    const store = readStore();
    store.months[key] = req.body;
    writeStore(store);
    res.json({ success: true, key, lastUpdated: store.lastUpdated });
  } catch (error) { next(error); }
});

// Retired: the old handler stored a raw password in a field named passwordHash.
app.post('/api/auth/update', (_req, res) => {
  res.status(410).json({ success: false, error: 'Legacy credential endpoint retired.' });
});

app.post('/api/reset', (req, res, next) => {
  try {
    const body = req.body ?? {};
    const store = readStore();
    if (body.scope === 'month') {
      const key = String(body.year) + '_' + String(body.month);
      if (!validMonthKey(key)) { res.status(400).json({ success: false, error: 'Invalid year or month' }); return; }
      delete store.months[key];
    } else if (body.scope === 'all') {
      store.months = {};
    } else {
      res.status(400).json({ success: false, error: 'scope must be month or all' }); return;
    }
    writeStore(store);
    res.json({ success: true, lastUpdated: store.lastUpdated });
  } catch (error) { next(error); }
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('Request failed:', error);
  if (res.headersSent) return;
  const isJsonError = error instanceof SyntaxError;
  res.status(isJsonError ? 400 : 500).json({
    success: false,
    error: isJsonError ? 'Invalid JSON request body' : 'Internal server error',
  });
});

async function startServer(): Promise<void> {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
    app.use('*', async (req, res, next) => {
      try {
        let template = fs.readFileSync(path.resolve(__dirname, 'index.html'), 'utf-8');
        template = await vite.transformIndexHtml(req.originalUrl, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (error) {
        vite.ssrFixStacktrace(error as Error);
        next(error);
      }
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => res.sendFile(path.resolve(distDir, 'index.html')));
  }
  app.listen(PORT, '0.0.0.0', () => console.log('MotiX tracker server running on port ' + PORT));
}

startServer().catch((error) => {
  console.error('Failed to start server:', error);
  process.exitCode = 1;
});
