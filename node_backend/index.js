import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import axios from 'axios';
import { createClient } from '@supabase/supabase-js';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables from mounted .env file or project root
const envPath = path.resolve(__dirname, '../.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}
dotenv.config();

// ──────────────────────────────────────────────────────────────────
// FAIL-FAST SUPABASE INITIALIZATION
// ──────────────────────────────────────────────────────────────────
const supabaseUrl = process.env.VITE_SUPABASE_URL;
const supabaseKey = process.env.VITE_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseKey) {
  throw new Error('CRITICAL: VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY must be set.');
}

const supabase = createClient(supabaseUrl, supabaseKey);

const ALLOW_DEV_AUTH =
  process.env.NODE_ENV !== 'production' &&
  process.env.ALLOW_MOCK_AUTH === 'true';

// Helper to verify user tokens (fail-closed)
async function verifyUserToken(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  if (ALLOW_DEV_AUTH && (token.startsWith('vidhichakshu-local-') || token.startsWith('mock-'))) {
    return {
      id: 'a0000000-0000-0000-0000-000000000001',
      email: 'dev@vidhichakshu.local',
      role: 'developer'
    };
  }

  try {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return null; // Fail CLOSED — never grant fallback admin
    return user;
  } catch (err) {
    console.error('[Auth Error] Supabase token verification failed:', err.message);
    return null;
  }
}

// ──────────────────────────────────────────────────────────────────
// SAFE PYTHON ENGINE BASE URL RESOLUTION
// ──────────────────────────────────────────────────────────────────
function getPythonEngineBaseUrl() {
  let raw = process.env.PYTHON_ENGINE_URL || 'http://localhost:8000/process';
  // If running locally without Docker container, fallback python_engine hostname to localhost
  if (raw.includes('python_engine') && !process.env.DOCKER_CONTAINER) {
    raw = raw.replace('python_engine', 'localhost');
  }
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return raw.replace(/\/process\/?$/, '').replace(/\/+$/, '');
  }
}

const pythonBaseUrl = getPythonEngineBaseUrl();

const mlClient = axios.create({
  baseURL: pythonBaseUrl,
  timeout: 120000
});

const ALLOWED_ORIGINS = (
  process.env.CORS_ORIGINS ||
  'http://localhost:8080,http://localhost:3000,http://localhost:5173,https://vidhichakshu.vercel.app,https://vidhichakshu.ai'
)
  .split(',')
  .map((o) => o.trim())
  .filter((o) => o && o !== '*');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('CORS origin not allowed'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type']
  })
);
app.use(express.json({ limit: '75mb' }));
app.use(express.urlencoded({ limit: '75mb', extended: true }));

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'VidhiChakshu API Gateway', version: '3.0.0' });
});

const ALLOWED_UPLOAD_EXTS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.tiff', '.bmp',
  '.wav', '.mp3', '.flac', '.m4a', '.txt'
]);
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB

// ──────────────────────────────────────────────────────────────────
// LOCAL FILE UPLOAD ENDPOINT (SOVEREIGN OFFLINE MODE)
// ──────────────────────────────────────────────────────────────────
app.post('/api/upload-file', async (req, res) => {
  const { fileName, fileData } = req.body;
  const authHeader = req.headers.authorization;
  const user = await verifyUserToken(authHeader);

  if (!user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!fileData || typeof fileData !== 'string') {
    return res.status(400).json({ error: 'No file data received' });
  }

  const ext = path.extname(fileName || '').toLowerCase();
  if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
    return res.status(400).json({ error: `Unsupported file extension: ${ext || 'none'}` });
  }

  try {
    // Strip data URL scheme prefix if present (e.g. "data:application/pdf;base64,")
    const base64Data = fileData.replace(/^data:[^,]+,/, '');
    if (base64Data.length > Math.ceil(MAX_UPLOAD_BYTES * 1.4)) {
      return res.status(413).json({ error: 'Payload exceeds 50 MB limit' });
    }

    const buffer = Buffer.from(base64Data, 'base64');
    if (buffer.length > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: 'Decoded file exceeds 50 MB limit' });
    }

    const uploadsDir = path.resolve(__dirname, '../uploads');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    const safeName = `${Date.now()}_${crypto.randomUUID().replace(/-/g, '')}${ext}`;
    const targetPath = path.resolve(uploadsDir, safeName);
    if (!targetPath.startsWith(uploadsDir + path.sep)) {
      return res.status(400).json({ error: 'Invalid upload path' });
    }

    fs.writeFileSync(targetPath, buffer);

    console.log(`[Upload] Saved local document: ${targetPath} (${buffer.length} bytes)`);
    res.json({
      success: true,
      filePath: targetPath,
      fileName: safeName,
      size: buffer.length
    });
  } catch (err) {
    console.error('Error saving local file upload:', err);
    res.status(500).json({ error: err.message || 'Failed to save local file' });
  }
});

// Proxy endpoint for processing documents
app.post('/api/process-document', async (req, res) => {
  const { documentPath, config } = req.body;
  const authHeader = req.headers.authorization;
  const user = await verifyUserToken(authHeader);

  if (!user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const mlResponse = await mlClient.post('/process', {
      documentPath,
      config
    }, {
      headers: {
        'Authorization': authHeader
      }
    });

    res.json(mlResponse.data);

  } catch (error) {
    const errCode = error?.code || error?.cause?.code || error?.errors?.[0]?.code;
    const errDetail = error?.response?.data?.error || error?.response?.data?.detail;
    const errorMessage = errDetail || error?.message || error?.errors?.[0]?.message || (errCode ? `ML Engine unreachable (${errCode})` : 'Internal Server Error forwarding to ML Engine');
    console.error('Error in processing:', errorMessage, errCode || '');
    const isTimeout = errCode === 'ECONNABORTED' || errCode === 'ETIMEDOUT';
    const statusCode = error.response?.status || (isTimeout ? 504 : errCode === 'ECONNREFUSED' ? 503 : 500);
    res.status(statusCode).json({ 
      success: false, 
      error: isTimeout
        ? 'Gateway Timeout waiting for ML Engine'
        : errCode === 'ECONNREFUSED'
          ? `ML Engine is offline or unreachable at ${pythonBaseUrl}. Please start python_backend on port 8000.`
          : errorMessage
    });
  }
});

// Proxy endpoint for checking job status
app.get('/api/job/:jobId', async (req, res) => {
  const { jobId } = req.params;
  const authHeader = req.headers.authorization;
  const user = await verifyUserToken(authHeader);

  if (!user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const mlResponse = await mlClient.get(`/job/${jobId}`, {
      headers: {
        'Authorization': authHeader
      },
      timeout: 10000
    });
    res.json(mlResponse.data);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error checking job:', errorMessage);
    const statusCode = error.response?.status || 500;
    res.status(statusCode).json({ status: 'failed', error: 'Could not fetch job status' });
  }
});

// Proxy endpoint for document chat
app.post('/api/chat', async (req, res) => {
  const { document_text, query, chat_history, config } = req.body;
  const authHeader = req.headers.authorization;
  const user = await verifyUserToken(authHeader);

  if (!user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const mlResponse = await mlClient.post('/chat', {
      document_text,
      query,
      chat_history,
      config
    }, {
      headers: {
        'Authorization': authHeader
      },
      timeout: 45000
    });

    res.json(mlResponse.data);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error in chat:', errorMessage);
    const statusCode = error.response?.status || 500;
    res.status(statusCode).json({ success: false, error: 'Could not fetch chat response' });
  }
});

// Proxy endpoint for generating certified PDF report
app.post('/api/export-pdf', async (req, res) => {
  const { document_data } = req.body;
  const authHeader = req.headers.authorization;
  const user = await verifyUserToken(authHeader);

  if (!user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const mlResponse = await mlClient.post('/export-pdf', {
      document_data
    }, {
      headers: {
        'Authorization': authHeader
      },
      responseType: 'arraybuffer',
      timeout: 30000
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="VidhiChakshu_Certified_Legal_Brief.pdf"');
    res.send(mlResponse.data);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error generating PDF:', errorMessage);
    res.status(500).json({ error: 'Failed to generate PDF report' });
  }
});

app.use((req, res) => {
  res.status(404).json({ error: 'Not Found' });
});

app.use((err, req, res, next) => {
  console.error('[Unhandled Gateway Error]:', err);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    error: err.message || 'Internal Server Error',
    code: err.code || err.type || 'GATEWAY_ERROR'
  });
});

app.listen(PORT, () => {
  console.log(`VidhiChakshu API Gateway running on port ${PORT}`);
  console.log(`Python ML Engine base URL: ${pythonBaseUrl}`);
});
