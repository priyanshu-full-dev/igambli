import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 5001;
const DATA_FILE = path.join(__dirname, 'data.json');
const TMP_DATA_FILE = '/tmp/data.json';
const REDIS_KEY = 'igambli_whatsapp_number';

// Admin Credentials
const ADMIN_USER = process.env.ADMIN_USER || 'prish07';
const ADMIN_PASS = process.env.ADMIN_PASS || '31012002';
const SECRET_KEY = process.env.JWT_SECRET || 'igambli_jwt_secret_31012002_prish07';
const SESSION_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

const DEFAULT_NUMBER = '9288684725';
let inMemoryNumber = DEFAULT_NUMBER;

app.use(cors());
app.use(express.json());

// Detect persistent Upstash Redis / Vercel KV REST credentials
function getRedisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    return { url: url.replace(/\/+$/, ''), token };
  }
  return null;
}

function isPersistentStorageEnabled() {
  return Boolean(getRedisConfig()) || !process.env.VERCEL;
}

async function redisCommand(commandArgs) {
  const config = getRedisConfig();
  if (!config) return null;

  const res = await fetch(config.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commandArgs),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Redis REST error (${res.status}): ${text}`);
  }

  return res.json();
}

// Token Helpers (Stateless HMAC - works seamlessly across Vercel serverless instances)
function generateToken() {
  const expiresAt = Date.now() + SESSION_EXPIRY_MS;
  const payload = `${ADMIN_USER}:${expiresAt}`;
  const signature = crypto.createHmac('sha256', SECRET_KEY).update(payload).digest('hex');
  return `${expiresAt}.${signature}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [expiresAtStr, signature] = parts;
  const expiresAt = parseInt(expiresAtStr, 10);
  if (isNaN(expiresAt) || Date.now() > expiresAt) return false;

  const payload = `${ADMIN_USER}:${expiresAt}`;
  const expectedSignature = crypto.createHmac('sha256', SECRET_KEY).update(payload).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature));
  } catch {
    return false;
  }
}

function readLocalFallback() {
  try {
    if (fs.existsSync(TMP_DATA_FILE)) {
      const content = fs.readFileSync(TMP_DATA_FILE, 'utf-8');
      const parsed = JSON.parse(content);
      if (parsed && parsed.whatsappNumber) {
        inMemoryNumber = parsed.whatsappNumber;
        return parsed;
      }
    }
  } catch {}

  try {
    if (fs.existsSync(DATA_FILE)) {
      const content = fs.readFileSync(DATA_FILE, 'utf-8');
      const parsed = JSON.parse(content);
      if (parsed && parsed.whatsappNumber) {
        inMemoryNumber = parsed.whatsappNumber;
        return parsed;
      }
    }
  } catch {}

  return { whatsappNumber: inMemoryNumber };
}

// Helper to read data (Upstash Redis / Vercel KV first, then local fallback)
async function readData() {
  const config = getRedisConfig();
  if (config) {
    try {
      const data = await redisCommand(['GET', REDIS_KEY]);
      if (data && typeof data.result === 'string' && data.result.trim()) {
        inMemoryNumber = data.result.trim();
        return { whatsappNumber: inMemoryNumber };
      }
    } catch (err) {
      console.error('Error reading from Redis:', err);
    }
  }

  return readLocalFallback();
}

// Helper to write data (Upstash Redis / Vercel KV + local/tmp files)
async function writeData(data) {
  inMemoryNumber = data.whatsappNumber;

  const config = getRedisConfig();
  if (config) {
    await redisCommand(['SET', REDIS_KEY, data.whatsappNumber]);
  }

  try {
    fs.writeFileSync(TMP_DATA_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch {}

  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch {
    // Expected on Vercel read-only filesystem
  }
}

function setNoCacheHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

// Strict Auth Middleware
function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return res.status(401).json({ success: false, message: 'Authentication required. Access denied.' });
  }

  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token || !verifyToken(token)) {
    return res.status(401).json({ success: false, message: 'Invalid or expired session. Please login.' });
  }

  next();
}

// 1. Public API: Get Current WhatsApp Number
app.get('/api/number', async (req, res) => {
  setNoCacheHeaders(res);
  try {
    const data = await readData();
    res.json({
      success: true,
      whatsappNumber: data.whatsappNumber || inMemoryNumber || DEFAULT_NUMBER,
      persistent: isPersistentStorageEnabled(),
    });
  } catch (err) {
    console.error('GET /api/number failed:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch WhatsApp number.' });
  }
});

// 2. Admin Login API
app.post('/api/login', (req, res) => {
  setNoCacheHeaders(res);
  const { username, password } = req.body || {};

  if (!username || !password) {
    return res.status(400).json({ success: false, message: 'Admin ID and password are required.' });
  }

  const cleanUser = String(username).trim();
  const cleanPass = String(password).trim();

  if (cleanUser === ADMIN_USER && cleanPass === ADMIN_PASS) {
    const token = generateToken();
    return res.json({
      success: true,
      token,
      message: 'Login successful',
    });
  }

  return res.status(401).json({ success: false, message: 'Invalid Admin ID or Password.' });
});

// 3. Admin API: Update WhatsApp Number (Protected Route)
app.post('/api/number', requireAuth, async (req, res) => {
  setNoCacheHeaders(res);
  try {
    const { whatsappNumber } = req.body || {};

    if (!whatsappNumber || typeof whatsappNumber !== 'string') {
      return res.status(400).json({ success: false, message: 'A valid WhatsApp phone number is required.' });
    }

    const cleanNumber = whatsappNumber.replace(/[\s\-\(\)\+]/g, '');

    if (!/^\d{10,15}$/.test(cleanNumber)) {
      return res.status(400).json({ success: false, message: 'Phone number must contain between 10 to 15 digits.' });
    }

    await writeData({ whatsappNumber: cleanNumber });

    res.json({
      success: true,
      whatsappNumber: cleanNumber,
      persistent: isPersistentStorageEnabled(),
      message: 'WhatsApp number updated successfully.',
    });
  } catch (err) {
    console.error('POST /api/number failed:', err);
    res.status(500).json({ success: false, message: 'Failed to save WhatsApp number to storage.' });
  }
});

// 4. Admin API: Verify Session Token
app.get('/api/verify', (req, res) => {
  setNoCacheHeaders(res);
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return res.status(401).json({ authenticated: false, message: 'No authorization provided.' });
  }

  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token || !verifyToken(token)) {
    return res.status(401).json({ authenticated: false, message: 'Invalid or expired session.' });
  }

  res.json({
    authenticated: true,
    username: ADMIN_USER,
    persistent: isPersistentStorageEnabled(),
  });
});

// 5. Admin API: Logout
app.post('/api/logout', (req, res) => {
  res.json({ success: true, message: 'Logged out successfully.' });
});

// Root check
app.get('/', (req, res) => {
  res.send('Booking Panel WhatsApp Backend API is running on Vercel.');
});

// Export app for Vercel Serverless Functions
export default app;

// Listen locally if run directly
if (process.env.NODE_ENV !== 'production' && !process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Backend server running on http://localhost:${PORT}`);
  });
}
