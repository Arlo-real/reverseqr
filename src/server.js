const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const QRCode = require('qrcode');
const multer = require('multer');
const WebSocket = require('ws');
const rateLimit = require('express-rate-limit');
const { execSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const ConnectionManager = require('./connectionManager');
const EncryptionManager = require('./encryptionManager');
const { encodeToPgp, decodeFromPgp } = require('./pgpWordlist');

const app = express();

// Trust exactly one proxy hop (nginx / cloudflared) so req.ip reflects the real
// client IP from X-Forwarded-For for accurate rate limiting.
// IMPORTANT: this is only safe because the app binds to a loopback/internal
// interface (see HOST below) so the single trusted hop is the reverse proxy or
// Cloudflare Tunnel — not a directly-reachable client that could spoof the header.
app.set('trust proxy', 1);

// Parse size strings like "100mb", "1gb", etc. into bytes
function parseSize(sizeStr) {
  if (typeof sizeStr === 'number') return sizeStr;
  if (!sizeStr) return null;
  
  const match = sizeStr.toString().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?$/);
  if (!match) {
    // Try parsing as plain number
    const num = parseInt(sizeStr);
    return isNaN(num) ? null : num;
  }
  
  const value = parseFloat(match[1]);
  const unit = match[2] || 'b';
  
  const multipliers = {
    'b': 1,
    'kb': 1024,
    'mb': 1024 * 1024,
    'gb': 1024 * 1024 * 1024,
    'tb': 1024 * 1024 * 1024 * 1024
  };
  
  return Math.floor(value * multipliers[unit]);
}

// Configuration
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const PORT = process.env.PORT || 3000;
// Interface to bind to. Defaults to loopback so the app is only reachable through
// a local reverse proxy or Cloudflare Tunnel (never directly from the network,
// which would let clients spoof X-Forwarded-For and bypass per-IP rate limits).
// Docker sets HOST=0.0.0.0 because the container network namespace isolates it.
const HOST = process.env.HOST || '127.0.0.1';
const MAX_FILE_SIZE_BYTES = parseSize(process.env.MAX_FILE_SIZE_BYTES) || 104857600; // 100MB default
const BODY_SIZE_LIMIT = process.env.BODY_SIZE_LIMIT || '50mb';
const SESSION_TIMEOUT_MS = parseInt(process.env.SESSION_TIMEOUT_MS || '900000'); // 15 minutes default
const CLEANUP_INTERVAL_MS = parseInt(process.env.CLEANUP_INTERVAL_MS || '300000'); // 5 minutes default
const FILE_RETENTION_TIME = parseInt(process.env.FILE_RETENTION_TIME || '30') * 60 * 1000; // Convert minutes to milliseconds
// Upload directory lives OUTSIDE public/ so uploaded (encrypted) files are never
// served by the static middleware. Downloads go only through /api/file/download.
const UPLOAD_DIR = path.join(__dirname, '../uploads');

// Rate limiting configuration
const GLOBAL_RATE_LIMIT_WINDOW_MS = parseInt(process.env.GLOBAL_RATE_LIMIT_WINDOW_MS || '60000');
const GLOBAL_RATE_LIMIT_MAX = parseInt(process.env.GLOBAL_RATE_LIMIT_MAX || '10000');
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000');
const RATE_LIMIT_MAX_REQUESTS = parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '100');
const SESSION_RATE_LIMIT_WINDOW_MS = parseInt(process.env.SESSION_RATE_LIMIT_WINDOW_MS || '60000');
const SESSION_RATE_LIMIT_MAX = parseInt(process.env.SESSION_RATE_LIMIT_MAX || '10');
const UPLOAD_RATE_LIMIT_WINDOW_MS = parseInt(process.env.UPLOAD_RATE_LIMIT_WINDOW_MS || '60000');
const UPLOAD_RATE_LIMIT_MAX = parseInt(process.env.UPLOAD_RATE_LIMIT_MAX || '5');

// Ensure upload directory exists
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// Map to track uploaded files and their creation timestamps
const uploadedFiles = new Map();

// Map to track active file downloads to prevent race conditions during cleanup
// Key: filename, Value: number of active downloads
const activeDownloads = new Map();

// Logging utility
function logEvent(ip, action, details = '') {
  const timestamp = new Date().toLocaleTimeString('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  console.log(`[${timestamp}] ${ip.padEnd(15)} | ${action.padEnd(20)} ${details}`);
}

// Security headers.
// These mirror the nginx config so they also apply when the app is run without a
// reverse proxy in front (e.g. local mode behind a Cloudflare Tunnel). A proxy may
// set its own copies; duplicates are harmless and the app-level values are safe defaults.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy',
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()');
  // Only advertise HSTS over HTTPS (the client-visible scheme after the proxy/tunnel).
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  }
  // No inline scripts anywhere in the app, so script-src can stay strict.
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; font-src 'self' data:; connect-src 'self' wss: ws:; " +
    "object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  next();
});

// Middleware
app.use(express.json({ limit: BODY_SIZE_LIMIT }));
app.use(express.urlencoded({ limit: BODY_SIZE_LIMIT, extended: true }));
app.use(express.static(path.join(__dirname, '../public')));

// Rate limiting middleware
// Global rate limiter (DDoS protection - all requests combined)
const globalDdosLimiter = rateLimit({
  windowMs: GLOBAL_RATE_LIMIT_WINDOW_MS,
  max: GLOBAL_RATE_LIMIT_MAX,
  message: { error: 'Server is under heavy load, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => 'global',  // All requests share same key
  skip: (req) => {
    // Always allow error image endpoints so they can be displayed during rate limiting
    return req.path === '/api/429-images' || req.path === '/api/404-images' || 
           req.path.startsWith('/429/') || req.path.startsWith('/404/');
  },
  handler: (req, res, next, options) => {
    console.log(`[RATE_LIMIT] Global DDoS limit exceeded - Path: ${req.path}, IP: ${req.ip}`);
    res.status(429).json(options.message);
  }
});

// General rate limiter for all API endpoints
const generalLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX_REQUESTS,
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // Skip rate limiting for static files and error image endpoints
    if (!req.path.startsWith('/api/')) return true;
    if (req.path === '/api/429-images' || req.path === '/api/404-images') return true;
    return false;
  },
  handler: (req, res, next, options) => {
    console.log(`[RATE_LIMIT] General API limit exceeded - Path: ${req.path}, IP: ${req.ip}`);
    res.status(429).json(options.message);
  }
});

// Stricter rate limiter for session creation (prevent session exhaustion)
const sessionLimiter = rateLimit({
  windowMs: SESSION_RATE_LIMIT_WINDOW_MS,
  max: SESSION_RATE_LIMIT_MAX,
  message: { error: 'Too many sessions created, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    console.log(`[RATE_LIMIT] Session creation limit exceeded - IP: ${req.ip}`);
    res.status(429).json(options.message);
  }
});

// Strictest rate limiter for file uploads
const uploadLimiter = rateLimit({
  windowMs: UPLOAD_RATE_LIMIT_WINDOW_MS,
  max: UPLOAD_RATE_LIMIT_MAX,
  message: { error: 'Too many uploads, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    console.log(`[RATE_LIMIT] Upload limit exceeded - IP: ${req.ip}`);
    res.status(429).json(options.message);
  }
});

// Apply global DDoS protection first (before per-IP limits)
app.use(globalDdosLimiter);

// Apply general rate limiting to all API routes
app.use('/api/', generalLimiter);

// Multer for file uploads - use disk storage to support large files
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, UPLOAD_DIR);
  },
  filename: (req, file, cb) => {
    // Use random filename without original name for privacy
    const randomName = `${Date.now()}_${Math.random().toString(36).substr(2, 9)}_${crypto.randomBytes(8).toString('hex')}`;
    cb(null, randomName);
  }
});

const upload = multer({ 
  storage,
  limits: { 
    fileSize: MAX_FILE_SIZE_BYTES,
    // Clients use one level of brackets for repeated file metadata (e.g. fileIvs[]).
    fieldNestingDepth: 1,
    fieldArrayIndexLimit: 0
  }
});

const uploadMessage = upload.fields([{ name: 'ciphertext', maxCount: 1 }, { name: 'files' }]);

async function validateMessageType(req, res, next) {
  const messageType = req.body?.messageType;
  if (messageType === 'text' || messageType === 'files') {
    return next();
  }

  // Multer has already written these files; rejected messages must not retain them.
  const files = Object.values(req.files || {}).flat();
  await Promise.all(files.map(file => fs.promises.unlink(file.path).catch(error => {
    if (error.code !== 'ENOENT') console.error('Error removing rejected upload:', error);
  })));
  return res.status(400).json({ error: 'messageType must be text or files' });
}

// Connection manager
const connManager = new ConnectionManager({
  sessionTimeoutMs: SESSION_TIMEOUT_MS,
  cleanupIntervalMs: CLEANUP_INTERVAL_MS
});

// Store DH instances temporarily (keyed by connection code)
const dhInstances = new Map();

// Store WebSocket connections (keyed by connection code)
// Each session can have multiple websocket clients (initiator + connector)
const wsConnections = new Map();

// Helper to broadcast to all clients in a session
function broadcastToSession(code, message) {
  const clients = wsConnections.get(code);
  if (clients) {
    const messageStr = JSON.stringify(message);
    clients.forEach((ws) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(messageStr);
      }
    });
  }
}

// Helper to notify specific role in a session
function notifySessionRole(code, role, message) {
  console.log('[SERVER] notifySessionRole called: code=', code, 'role=', role);
  console.log('[SERVER] Current wsConnections keys:', Array.from(wsConnections.keys()));
  const clients = wsConnections.get(code);
  if (clients) {
    const messageStr = JSON.stringify(message);
    let notified = 0;
    console.log('[SERVER] Found', clients.size, 'clients for code', code);
    clients.forEach((ws) => {
      console.log('[SERVER] Client role=', ws.role, 'readyState=', ws.readyState, 'WebSocket.OPEN=', WebSocket.OPEN);
      if (ws.readyState === WebSocket.OPEN && ws.role === role) {
        ws.send(messageStr);
        notified++;
      }
    });
    console.log(`[SERVER] notifySessionRole: code=${code}, role=${role}, clients=${clients.size}, notified=${notified}`);
  } else {
    console.log(`[SERVER] notifySessionRole: code=${code}, role=${role}, no clients connected`);
  }
}


// * Clean up expired uploaded files

function cleanupExpiredFiles() {
  const now = Date.now();
  let deletedCount = 0;

  try {
    // Read all files in the upload directory
    const files = fs.readdirSync(UPLOAD_DIR);
    
    files.forEach((filename) => {
      const filepath = path.join(UPLOAD_DIR, filename);
      
      try {
        // Get file stats to check creation time
        const stats = fs.statSync(filepath);
        const fileAge = now - stats.mtimeMs; // Use modification time
        
        // If file is older than retention time, delete it
        if (fileAge > FILE_RETENTION_TIME) {
          // Check if file has active downloads - skip if so
          const downloadCount = activeDownloads.get(filename) || 0;
          if (downloadCount > 0) {
            console.log(`Skipping deletion of ${filename} - ${downloadCount} active download(s)`);
          } else {
            fs.unlinkSync(filepath);
            uploadedFiles.delete(filename); // Also remove from map if present
            console.log(`Deleted expired file: ${filename} (age: ${Math.round(fileAge / 1000 / 60)} min)`);
            deletedCount++;
          }
        }
      } catch (err) {
        if (err.code !== 'ENOENT') {
          console.error(`Error processing file ${filename}:`, err.message);
        }
      }
    });
    
    if (deletedCount > 0) {
      console.log(`Cleanup complete: deleted ${deletedCount} expired file(s)`);
    }
  } catch (err) {
    console.error('Error during cleanup:', err.message);
  }
}

// Run cleanup on startup to clean up files from previous sessions
console.log('Running initial cleanup of expired files...');
cleanupExpiredFiles();

// Start cleanup timer for recurring cleanup
const cleanupInterval = setInterval(cleanupExpiredFiles, CLEANUP_INTERVAL_MS);

/**
 * Get available disk space for the upload directory
 * Returns available bytes or null if unable to determine
 */
function getAvailableStorage() {
  try {
    // Use df command to get available space (works on Linux/Mac)
    const output = execSync(`df -B1 "${UPLOAD_DIR}" | tail -1 | awk '{print $4}'`, { encoding: 'utf8' });
    const availableBytes = parseInt(output.trim());
    return isNaN(availableBytes) ? null : availableBytes;
  } catch (error) {
    console.error('Error checking disk space:', error.message);
    return null;
  }
}

/**
 * Middleware to check storage before accepting uploads
 * Compares available disk space against the incoming file size
 * If storage is low, attempts cleanup first, then rejects if still insufficient
 */
function checkStorageMiddleware(req, res, next) {
  const contentLength = parseInt(req.headers['content-length'] || '0');
  
  if (contentLength === 0) {
    // No content-length header or zero size, proceed
    return next();
  }
  
  let availableSpace = getAvailableStorage();
  
  if (availableSpace === null) {
    // Can't determine space - try cleanup first as a precaution, then proceed
    // Flag the request so we can provide a better error if upload fails
    console.log('Warning: Unable to determine available storage space, attempting precautionary cleanup');
    cleanupExpiredFiles();
    req.storageCheckFailed = true;
    return next();
  }
  
  if (availableSpace < contentLength) {
    console.log(`Insufficient storage: ${formatBytes(availableSpace)} available, file size: ${formatBytes(contentLength)}`);
    console.log('Triggering cleanup of expired files...');
    
    // Try to free up space by cleaning expired files
    cleanupExpiredFiles();
    
    // Check again after cleanup
    availableSpace = getAvailableStorage();
    
    if (availableSpace !== null && availableSpace < contentLength) {
      console.log(`Still insufficient storage after cleanup: ${formatBytes(availableSpace)} available`);
      return res.status(507).json({ 
        error: 'Server storage is full. Please try again later.',
        availableSpace: formatBytes(availableSpace),
        fileSize: formatBytes(contentLength)
      });
    }
  }
  
  next();
}

// ============ ROUTES ============

/**
 * Main page - displays QR code with connection code
 */
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

/**
 * Connect page - scans QR code or inputs connection code
 */
app.get('/connect', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/connect.html'));
});


/**
 * API: Create a new main session (main initiates)
 * Now accepts the main's DH public key from the browser
 */
app.post('/api/session/create', sessionLimiter, async (req, res) => {
  try {
    const { initiatorDhPublicKey } = req.body;
    const clientIp = req.ip;
    
    const code = connManager.createConnection({
      mode: 'initiator',
      initiatorDhPublicKey: initiatorDhPublicKey || null
    });

    // Get the main token for WebSocket authentication
    const conn = connManager.getConnection(code);
    const wsToken = conn.mainToken;

    // Log the event
    logEvent(clientIp, 'created session', `(${code})`);

    // Generate QR code URL
    const qrUrl = `${BASE_URL}/join?code=${code}`;
    const qrCode = await QRCode.toDataURL(qrUrl, { width: 300 });

    // Encode connection code as PGP words (from hex string to bytes)
    const codeBuffer = Buffer.from(code, 'hex');
    const pgpCode = encodeToPgp(codeBuffer);

    res.json({
      code,
      pgpCode,
      qrCode,
      baseUrl: BASE_URL,
      wsToken  // Token for WebSocket authentication
    });
  } catch (error) {
    console.error('Error creating session:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * API: Join an existing session as connector
 * Now accepts the connector's DH public key from the browser
 * Only one connector allowed per session
 */
app.post('/api/session/join', (req, res) => {
  try {
    let { code, responderDhPublicKey } = req.body;
    const clientIp = req.ip;
    console.log('[SERVER] /api/session/join called with code:', code);

    if (!code) {
      return res.status(400).json({ error: 'Code is required' });
    }

    // Normalize code to uppercase for consistency
    code = code.toUpperCase();
    console.log('[SERVER] After uppercase normalization, code is:', code);

    const conn = connManager.getConnection(code);
    if (!conn) {
      console.log('[SERVER] Connection not found for code:', code);
      return res.status(404).json({ error: 'Connection not found' });
    }

    // Check if a connector is already connected
    if (conn.senderConnected) {
      return res.status(409).json({ error: 'A connector is already connected to this session. Only one connector allowed.' });
    }

    // Mark that a connector is now connected
    conn.senderConnected = true;

    // Generate connector token for WebSocket authentication
    const wsToken = connManager.generateSenderToken(code);

    // Log the event
    logEvent(clientIp, 'joined session', `(${code})`);

    // Store connector's DH public key if provided
    if (responderDhPublicKey) {
      connManager.setResponderPublicKey(code, responderDhPublicKey);
      
      // Notify main via WebSocket that connector's key is available
      notifySessionRole(code, 'main', {
        type: 'sender-key-available',
        responderPublicKey: responderDhPublicKey
      });
    }

    console.log('[SERVER] Returning successful join response with code:', code);
    res.json({
      success: true,
      initiatorPublicKey: conn.initiatorDhPublicKey,
      responderPublicKey: conn.responderDhPublicKey,
      code,
      wsToken  // Token for WebSocket authentication
    });
  } catch (error) {
    console.error('Error joining session:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * API: Get session status and DH public keys (for main to poll for connector's key)
 */
app.get('/api/session/status/:code', (req, res) => {
  try {
    let code = req.params.code;
    if (!code) {
      return res.status(400).json({ error: 'Code is required' });
    }
    
    code = code.toUpperCase();
    const conn = connManager.getConnection(code);
    
    if (!conn) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    res.json({
      status: conn.status,
      initiatorPublicKey: conn.initiatorDhPublicKey,
      responderPublicKey: conn.responderDhPublicKey
    });
  } catch (error) {
    console.error('Error getting session status:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/message/send', uploadLimiter, checkStorageMiddleware, uploadMessage, validateMessageType, (req, res) => {
  try {
    let { code, messageType, ciphertext, iv, authTag, hash, text } = req.body;
    const clientIp = req.ip;
    
    // Handle file IVs and hashes from FormData
    // Note: form-data parser converts 'fileIvs[]' to 'fileIvs' when parsing multipart
    let fileIvs = [];
    let fileHashes = [];
    let fileNames = [];
    let fileNameIvs = [];
    
    // Try both forms: 'fileIvs[]' and 'fileIvs' (form-data strips the brackets)
    const ivKey = req.body['fileIvs[]'] !== undefined ? 'fileIvs[]' : 'fileIvs';
    const hashKey = req.body['fileHashes[]'] !== undefined ? 'fileHashes[]' : 'fileHashes';
    const nameKey = req.body['fileNames[]'] !== undefined ? 'fileNames[]' : 'fileNames';
    const nameIvKey = req.body['fileNameIvs[]'] !== undefined ? 'fileNameIvs[]' : 'fileNameIvs';
    
    if (req.body[ivKey]) {
      fileIvs = Array.isArray(req.body[ivKey]) 
        ? req.body[ivKey] 
        : [req.body[ivKey]];
    }
    
    if (req.body[hashKey]) {
      fileHashes = Array.isArray(req.body[hashKey]) 
        ? req.body[hashKey] 
        : [req.body[hashKey]];
    }
    
    if (req.body[nameKey]) {
      fileNames = Array.isArray(req.body[nameKey]) 
        ? req.body[nameKey] 
        : [req.body[nameKey]];
    }
    
    if (req.body[nameIvKey]) {
      fileNameIvs = Array.isArray(req.body[nameIvKey]) 
        ? req.body[nameIvKey] 
        : [req.body[nameIvKey]];
    }

    if (!code) {
      return res.status(400).json({ error: 'Code is required' });
    }

    // Normalize code to uppercase
    code = code.toUpperCase();

    const conn = connManager.getConnection(code);
    if (!conn) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    let messageData = {
      type: messageType,
      timestamp: Date.now()
    };

    if (messageType === 'text') {
      // Handle binary ciphertext that was sent as a file (Blob)
      let ciphertextFilename = null;
      
      // Check if ciphertext was sent as a file (binary Blob)
      const ciphertextFiles = req.files && req.files['ciphertext'];
      if (ciphertextFiles && ciphertextFiles.length > 0) {
        const ciphertextFile = ciphertextFiles[0];
        // Keep the file on disk, just reference it by filename
        ciphertextFilename = ciphertextFile.filename;
        uploadedFiles.set(ciphertextFilename, Date.now()); // Track for cleanup
      }
      
      if (!ciphertextFilename) {
        return res.status(400).json({ error: 'Encrypted message file required' });
      }
      
      // Store encrypted text message with file reference
      messageData = {
        ...messageData,
        ciphertextFile: ciphertextFilename,
        iv,
        authTag,
        hash,
        text: text || ''
      };
    } else if (messageType === 'files') {
      // Handle encrypted file uploads
      const actualFiles = (req.files && req.files['files']) || [];
      if (actualFiles.length === 0) {
        return res.status(400).json({ error: 'No files provided' });
      }

      const encryptedFiles = [];

      for (let i = 0; i < actualFiles.length; i++) {
        const file = actualFiles[i];
        // With disk storage, files are already saved - just reference them
        const filename = file.filename; // filename from disk storage
        const iv = fileIvs[i] || '';
        const hash = fileHashes[i] || '';
        const encryptedName = fileNames[i] || '';
        const nameIv = fileNameIvs[i] || '';

        // Track the file for cleanup
        uploadedFiles.set(filename, Date.now());

        encryptedFiles.push({
          filename,
          size: file.size,
          iv: iv,
          hash: hash,
          encryptedName: encryptedName,
          nameIv: nameIv
        });
      }

      messageData = {
        ...messageData,
        files: encryptedFiles
      };
    }

    // Store the message from connector
    connManager.storeMessage(code, 'connector', messageData);
    
    // Calculate total size for logging
    // For text messages: ciphertext is sent as a binary file (no base64 encoding)
    let totalSize = 0;
    if (messageType === 'text') {
      // Use the ciphertext file size if it was uploaded
      const ciphertextFiles = req.files && req.files['ciphertext'];
      if (ciphertextFiles && ciphertextFiles.length > 0) {
        totalSize += ciphertextFiles[0].size;
      }
    }
    const sentFiles = (req.files && req.files['files']) || [];
    if (messageType === 'files') {
      sentFiles.forEach(file => {
        totalSize += file.size;
      });
    }
    
    // Log the event with formatted file size
    const action = messageType === 'files' ? 'sent file(s)' : 'sent message';
    const details = messageType === 'files' ? `(${sentFiles.length} files) size: ${formatBytes(totalSize)}` : `size: ${formatBytes(totalSize)}`;
    logEvent(clientIp, action, details);
    
    // Notify main via WebSocket that a new message is available
    notifySessionRole(code, 'main', {
      type: 'message-available',
      messageId: messageData.timestamp,
      messageType: messageData.type,
      sender: 'connector'
    });

    res.json({
      success: true,
      messageId: messageData.timestamp
    });
  } catch (error) {
    console.error('Error sending message:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * API: Send message from main to connector
 * Similar to /api/message/send but stores in mainMessages array
 */
app.post('/api/message/send/main', uploadLimiter, checkStorageMiddleware, uploadMessage, validateMessageType, (req, res) => {
  try {
    let { code, messageType, ciphertext, iv, authTag, hash, text } = req.body;
    const clientIp = req.ip;
    console.log('[SERVER] /api/message/send/main called with code:', code, 'messageType:', messageType);
    
    // Handle file IVs and hashes from FormData
    let fileIvs = [];
    let fileHashes = [];
    let fileNames = [];
    let fileNameIvs = [];
    
    // Try both forms: 'fileIvs[]' and 'fileIvs' (form-data strips the brackets)
    const ivKey = req.body['fileIvs[]'] !== undefined ? 'fileIvs[]' : 'fileIvs';
    const hashKey = req.body['fileHashes[]'] !== undefined ? 'fileHashes[]' : 'fileHashes';
    const nameKey = req.body['fileNames[]'] !== undefined ? 'fileNames[]' : 'fileNames';
    const nameIvKey = req.body['fileNameIvs[]'] !== undefined ? 'fileNameIvs[]' : 'fileNameIvs';
    
    if (req.body[ivKey]) {
      fileIvs = Array.isArray(req.body[ivKey]) 
        ? req.body[ivKey] 
        : [req.body[ivKey]];
    }
    
    if (req.body[hashKey]) {
      fileHashes = Array.isArray(req.body[hashKey]) 
        ? req.body[hashKey] 
        : [req.body[hashKey]];
    }
    
    if (req.body[nameKey]) {
      fileNames = Array.isArray(req.body[nameKey]) 
        ? req.body[nameKey] 
        : [req.body[nameKey]];
    }
    
    if (req.body[nameIvKey]) {
      fileNameIvs = Array.isArray(req.body[nameIvKey]) 
        ? req.body[nameIvKey] 
        : [req.body[nameIvKey]];
    }

    if (!code) {
      return res.status(400).json({ error: 'Code is required' });
    }

    // Normalize code to uppercase
    code = code.toUpperCase();

    const conn = connManager.getConnection(code);
    if (!conn) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    let messageData = {
      type: messageType,
      timestamp: Date.now()
    };

    if (messageType === 'text') {
      // Handle binary ciphertext that was sent as a file (Blob)
      let ciphertextFilename = null;
      
      // Check if ciphertext was sent as a file (binary Blob)
      const ciphertextFiles = req.files && req.files['ciphertext'];
      if (ciphertextFiles && ciphertextFiles.length > 0) {
        const ciphertextFile = ciphertextFiles[0];
        // Keep the file on disk, just reference it by filename
        ciphertextFilename = ciphertextFile.filename;
        uploadedFiles.set(ciphertextFilename, Date.now()); // Track for cleanup
      }
      
      if (!ciphertextFilename) {
        return res.status(400).json({ error: 'Encrypted message file required' });
      }
      
      // Store encrypted text message with file reference
      messageData = {
        ...messageData,
        ciphertextFile: ciphertextFilename,
        iv,
        authTag,
        hash,
        text: text || ''
      };
    } else if (messageType === 'files') {
      // Handle encrypted file uploads
      const actualFiles = (req.files && req.files['files']) || [];
      if (actualFiles.length === 0) {
        return res.status(400).json({ error: 'No files provided' });
      }

      const encryptedFiles = [];

      for (let i = 0; i < actualFiles.length; i++) {
        const file = actualFiles[i];
        const filename = file.filename;
        const iv = fileIvs[i] || '';
        const hash = fileHashes[i] || '';
        const encryptedName = fileNames[i] || '';
        const nameIv = fileNameIvs[i] || '';

        // Track the file for cleanup
        uploadedFiles.set(filename, Date.now());

        encryptedFiles.push({
          filename,
          size: file.size,
          iv: iv,
          hash: hash,
          encryptedName: encryptedName,
          nameIv: nameIv
        });
      }

      messageData = {
        ...messageData,
        files: encryptedFiles
      };
    }

    // Store the message from main
    console.log('[SERVER] Storing message from main for code:', code);
    connManager.storeMessage(code, 'main', messageData);
    console.log('[SERVER] Message stored, notifying connector');
    
    // Calculate total size for logging
    // For text messages: ciphertext is sent as a binary file (no base64 encoding)
    let totalSize = 0;
    if (messageType === 'text') {
      // Use the ciphertext file size if it was uploaded
      const ciphertextFiles = req.files && req.files['ciphertext'];
      if (ciphertextFiles && ciphertextFiles.length > 0) {
        totalSize += ciphertextFiles[0].size;
      }
    }
    const sentFiles = (req.files && req.files['files']) || [];
    if (messageType === 'files') {
      sentFiles.forEach(file => {
        totalSize += file.size;
      });
    }
    
    // Log the event with formatted file size
    const action = messageType === 'files' ? 'sent file(s) [MAIN]' : 'sent message [MAIN]';
    const details = messageType === 'files' ? `(${sentFiles.length} files) size: ${formatBytes(totalSize)}` : `size: ${formatBytes(totalSize)}`;
    logEvent(clientIp, action, details);
    
    // Notify connector via WebSocket that a new message is available from main
    console.log('[SERVER] Calling notifySessionRole for code:', code, 'role: sender');
    notifySessionRole(code, 'sender', {
      type: 'message-available',
      messageId: messageData.timestamp,
      messageType: messageData.type,
      sender: 'main'
    });

    res.json({
      success: true,
      messageId: messageData.timestamp
    });
  } catch (error) {
    console.error('Error sending message from main:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * API: Retrieve encrypted messages for a connection
 */
app.get('/api/message/retrieve/:code', (req, res) => {
  try {
    let { code } = req.params;

    // Normalize code to uppercase
    code = code.toUpperCase();

    const conn = connManager.getConnection(code);
    if (!conn) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    const messages = connManager.getMessages(code);
    res.json({
      messages
    });
  } catch (error) {
    console.error('Error retrieving messages:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * API: Retrieve encrypted messages for a connection (connector retrieves main's messages)
 */
app.get('/api/message/retrieve-for-connector/:code', (req, res) => {
  try {
    let { code } = req.params;

    // Normalize code to uppercase
    code = code.toUpperCase();

    const conn = connManager.getConnection(code);
    if (!conn) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    const messages = connManager.getMessagesFromMain(code);
    res.json({
      messages
    });
  } catch (error) {
    console.error('Error retrieving messages for connector:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * API: Download encrypted file
 */
app.get('/api/file/download/:filename', (req, res) => {
  try {
    // Sanitize filename to prevent directory traversal
    const filename = path.basename(req.params.filename);
    const filepath = path.resolve(UPLOAD_DIR, filename);
    const uploadDirResolved = path.resolve(UPLOAD_DIR);
    const clientIp = req.ip;

    // Security: prevent directory traversal with proper path comparison
    if (!filepath.startsWith(uploadDirResolved + path.sep)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!fs.existsSync(filepath)) {
      return res.status(404).json({ error: 'File not found' });
    }

    // Log the event
    logEvent(clientIp, 'downloaded file', filename);

    // Track active download to prevent cleanup race condition
    const currentCount = activeDownloads.get(filename) || 0;
    activeDownloads.set(filename, currentCount + 1);

    // Helper to decrement download count
    const decrementDownload = () => {
      const count = activeDownloads.get(filename) || 1;
      if (count <= 1) {
        activeDownloads.delete(filename);
      } else {
        activeDownloads.set(filename, count - 1);
      }
    };

    // Stream file as binary instead of loading entire file into memory
    res.setHeader('Content-Type', 'application/octet-stream');
    const stream = fs.createReadStream(filepath);
    
    stream.on('error', (error) => {
      console.error('Stream error:', error);
      decrementDownload();
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to download file' });
      }
    });
    
    stream.on('end', () => {
      decrementDownload();
    });
    
    // Also handle client disconnect
    res.on('close', () => {
      if (!res.writableEnded) {
        decrementDownload();
        stream.destroy();
      }
    });
    
    stream.pipe(res);
  } catch (error) {
    console.error('Error downloading file:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Redirect from QR code
 */
app.get('/join', (req, res) => {
  const { code } = req.query;
  if (!code) {
    return res.redirect('/connect');
  }
  res.redirect(`/connect?code=${code}`);
});

/**
 * Health check
 */
app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

/**
 * API: Get server configuration
 */
app.get('/api/config', (req, res) => {
  const bodyLimitBytes = parseSize(BODY_SIZE_LIMIT);
  res.json({
    maxFileSize: MAX_FILE_SIZE_BYTES,
    maxFileSizeFormatted: formatBytes(MAX_FILE_SIZE_BYTES),
    bodySize: bodyLimitBytes,
    bodyLimit: BODY_SIZE_LIMIT,
    bodyLimitFormatted: formatBytes(bodyLimitBytes),
    sessionTimeout: SESSION_TIMEOUT_MS,
    fileRetention: FILE_RETENTION_TIME
  });
});

/**
 * API: Get list of 429 rate limit images
 */
app.get('/api/429-images', (req, res) => {
  const imagesDir = path.join(__dirname, '../public/429');
  try {
    const files = fs.readdirSync(imagesDir);
    const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];
    const images = files.filter(file => {
      const ext = path.extname(file).toLowerCase();
      return imageExtensions.includes(ext);
    });
    res.json({ images });
  } catch (error) {
    res.json({ images: [] });
  }
});

/**
 * API: Get list of 404 images
 */
app.get('/api/404-images', (req, res) => {
  const imagesDir = path.join(__dirname, '../public/404');
  try {
    const files = fs.readdirSync(imagesDir);
    const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];
    const images = files.filter(file => {
      const ext = path.extname(file).toLowerCase();
      return imageExtensions.includes(ext);
    });
    res.json({ images });
  } catch (error) {
    res.json({ images: [] });
  }
});

// ============ 404 HANDLER ============

// Catch-all route for 404 - must be after all other routes
app.use((req, res, next) => {
  // Only serve 404 page for non-API routes
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Endpoint not found' });
  }
  res.status(404).sendFile(path.join(__dirname, '../public/404.html'));
});

// ============ ERROR HANDLING ============

// Handle multer errors (file too large, etc.)
app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ 
        error: `File too large. Maximum size is ${formatBytes(MAX_FILE_SIZE_BYTES)}`
      });
    }
    if (error.code === 'LIMIT_FIELD_NESTING' || error.code === 'LIMIT_FIELD_ARRAY_INDEX') {
      return res.status(400).json({ error: error.message });
    }
    if (error.code === 'LIMIT_PART_COUNT') {
      return res.status(400).json({ error: 'Too many parts in form data' });
    }
    if (error.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({ error: 'Too many files' });
    }
  } else if (error.code === 'ENOSPC') {
    // Disk full - no space left on device
    console.error('Disk full error:', error);
    
    // Try cleanup and report the error
    console.log('Triggering emergency cleanup of expired files...');
    cleanupExpiredFiles();
    
    const storageInfo = req.storageCheckFailed 
      ? ' (storage check was unable to determine available space beforehand)'
      : '';
    
    return res.status(507).json({ 
      error: `Server storage is full. Please try again later.${storageInfo}`
    });
  } else if (error.status === 413) {
    return res.status(413).json({ error: 'Payload too large' });
  }
  
  // Pass other errors to default handler
  next(error);
});

// Default error handler
app.use((error, req, res, next) => {
  console.error('Unhandled error:', error);
  res.status(500).json({ 
    error: error.message || 'Internal server error'
  });
});

// Helper function to format bytes
function formatBytes(bytes) {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

// ============ START SERVER ============

const server = app.listen(PORT, HOST, () => {
  console.log(`ReverseQR server running at ${BASE_URL}`);
  console.log(`Listening on ${HOST}:${PORT}`);
  console.log(`Connect: ${BASE_URL}/connect`);
  console.log(`\nConfiguration:`);
  console.log(`   • Max file size: ${formatBytes(MAX_FILE_SIZE_BYTES)}`);
  console.log(`   • Body size limit: ${formatBytes(parseSize(BODY_SIZE_LIMIT))}`);
  console.log(`   • Session timeout: ${SESSION_TIMEOUT_MS / 1000 / 60} minutes`);
  console.log(`   • File retention: ${FILE_RETENTION_TIME / 1000 / 60} minutes`);
  console.log(`   • Cleanup interval: ${CLEANUP_INTERVAL_MS / 1000 / 60} minutes`);
});

// ============ WEBSOCKET SERVER ============

const wss = new WebSocket.Server({ server });

// Helper function to get client IP from WebSocket connection
function getWebSocketClientIp(ws, req) {
  // Try to get IP from request (if available)
  if (req && req.ip) return req.ip;
  // Fallback to socket remote address
  if (ws._socket && ws._socket.remoteAddress) {
    return ws._socket.remoteAddress.replace(/::ffff:/, '');
  }
  return 'unknown';
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  
  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      
      // Handle subscription to a session
      if (data.type === 'subscribe') {
        let { code, role, token } = data;
        if (!code) {
          ws.send(JSON.stringify({ type: 'error', message: 'No session code provided' }));
          return;
        }

        // Normalize code to uppercase for consistency
        code = code.toUpperCase();
        console.log('[SERVER WS] Subscribe request: code=', code, 'role=', role);

        // Validate the authentication token
        if (!token || !connManager.validateToken(code, role, token)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid or missing authentication token' }));
          console.log(`[SERVER WS] Rejected unauthorized ${role || 'unknown'} subscription to session ${code}`);
          return;
        }
        console.log('[SERVER WS] Subscription accepted for role ', role, ' on code ', code);
        
        // Store the session code and role on the websocket
        ws.sessionCode = code;
        ws.role = role || 'unknown';
        const clientIp = getWebSocketClientIp(ws, req);
        ws.clientIp = clientIp;
        
        // Add this websocket to the session's client list
        if (!wsConnections.has(code)) {
          wsConnections.set(code, new Set());
        }
        wsConnections.get(code).add(ws);
        
        ws.send(JSON.stringify({ type: 'subscribed', code, role: ws.role }));
        
        // Check if there's already data to send
        const session = connManager.getConnection(code);
        
        // Log main reconnections with different IP
        if (ws.role === 'main' && session && session.mainIp && session.mainIp !== clientIp) {
          logEvent(clientIp, 'main reconnected', `session ${code} (previous IP: ${session.mainIp})`);
        }
        
        // Track main IP for reconnection detection
        if (ws.role === 'main' && session) {
          session.mainIp = clientIp;
        }
        if (session) {
          // If main subscribes and connector's key is available, notify immediately
          if (ws.role === 'main' && session.responderDhPublicKey) {
            ws.send(JSON.stringify({
              type: 'sender-key-available',
              responderPublicKey: session.responderDhPublicKey
            }));
          }
          // If connector subscribes and initiator's key is available, notify immediately
          if (ws.role === 'sender' && session.initiatorDhPublicKey) {
            ws.send(JSON.stringify({
              type: 'initiator-key-available',
              initiatorPublicKey: session.initiatorDhPublicKey
            }));
          }
        }

        // If main subscribes, check for any queued messages
        if (ws.role === 'main') {
          const messages = connManager.getMessages(code);
          if (messages && messages.length > 0) {
            // Notify main that messages are available
            ws.send(JSON.stringify({
              type: 'message-available',
              messageCount: messages.length
            }));
          }
        }
      }


      // Handle ping/keepalive
      if (data.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
      
    } catch (error) {
      console.error('WebSocket message error:', error);
    }
  });
  
  ws.on('close', () => {
    // Remove from session's client list
    if (ws.sessionCode) {
      const clients = wsConnections.get(ws.sessionCode);
      if (clients) {
        clients.delete(ws);
        if (clients.size === 0) {
          wsConnections.delete(ws.sessionCode);
        }
      }
      
      // If a connector disconnects, clear the senderConnected flag
      if (ws.role === 'sender') {
        const conn = connManager.getConnection(ws.sessionCode);
        if (conn) {
          conn.senderConnected = false;
        }
      } else {
        // Client disconnected
      }
    }
  });
  
  ws.on('error', (error) => {
    console.error('WebSocket error:', error);
  });
});

// Ping all clients every 30 seconds to keep connections alive
const wsHeartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) {
      console.log('WebSocket: Terminating inactive client');
      return ws.terminate();
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

// Graceful shutdown handler
function gracefulShutdown(signal) {
  console.log(`${signal} received, shutting down gracefully...`);
  
  // Clear all intervals
  clearInterval(cleanupInterval);
  clearInterval(wsHeartbeat);
  connManager.stopCleanupTimer();
  
  // Force exit after 5 seconds if graceful shutdown fails
  const forceExitTimeout = setTimeout(() => {
    console.log('Forcing exit after timeout...');
    process.exit(1);
  }, 5000);
  
  // Close all WebSocket connections
  wss.clients.forEach((client) => {
    try {
      client.terminate();
    } catch (e) {
      // Ignore errors during cleanup
    }
  });
  
  // Close WebSocket server
  wss.close(() => {
    console.log('WebSocket server closed');
    
    // Close HTTP server
    server.close(() => {
      console.log('Server closed');
      clearTimeout(forceExitTimeout);
      process.exit(0);
    });
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

module.exports = app;
