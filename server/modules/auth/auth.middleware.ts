// @ts-nocheck -- JWT request augmentation is narrowed by Auth route contracts.
import jwt from 'jsonwebtoken';

import { IS_PLATFORM, secretsMatch } from '@/shared/utils.js';

import { userDb, appConfigDb } from '../database/index.js';

// Use env var if set, otherwise auto-generate a unique secret per installation
const JWT_SECRET = process.env.JWT_SECRET || appConfigDb.getOrCreateJwtSecret();

// Optional API key middleware
const validateApiKey = (req, res, next) => {
  // Skip API key validation if not configured
  if (!process.env.API_KEY) {
    return next();
  }
  
  if (!secretsMatch(req.headers['x-api-key'], process.env.API_KEY)) {
    return res.status(401).json({ error: 'Invalid API key' });
  }
  next();
};

// Scoped cookie used so multi-file HTML previews served from
// `/api/file-tree/projects/:projectId/preview/*` can load relative sub-resources
// (CSS, JS, JSON, images) without embedding a JWT in every asset URL.
const PREVIEW_COOKIE_NAME = 'cloudcli_preview_token';
const PREVIEW_TOKEN_SCOPE = 'file-preview';
const PREVIEW_COOKIE_MAX_AGE_SECONDS = 2 * 60 * 60;
const FILE_PREVIEW_PATH_PATTERN = /^\/api\/file-tree\/projects\/[^/]+\/preview(?:\/|$)/;

const isFilePreviewRequest = (req) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false;
  }
  const requestPath = (req.originalUrl || `${req.baseUrl || ''}${req.path || ''}`).split('?')[0];
  return FILE_PREVIEW_PATH_PATTERN.test(requestPath);
};

const readCookieValue = (cookieHeader, name) => {
  if (typeof cookieHeader !== 'string' || !cookieHeader) {
    return null;
  }
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const rawValue = trimmed.slice(prefix.length);
      try {
        return decodeURIComponent(rawValue);
      } catch {
        return rawValue;
      }
    }
  }
  return null;
};

const generatePreviewToken = (user) => {
  return jwt.sign(
    {
      userId: user.id,
      username: user.username,
      scope: PREVIEW_TOKEN_SCOPE,
    },
    JWT_SECRET,
    { expiresIn: `${PREVIEW_COOKIE_MAX_AGE_SECONDS}s` },
  );
};

const buildPreviewCookieHeader = (req, token) => {
  const isSecure = Boolean(
    req.secure
    || (typeof req.headers['x-forwarded-proto'] === 'string'
      && req.headers['x-forwarded-proto'].split(',')[0].trim() === 'https'),
  );
  const segments = [
    `${PREVIEW_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/api/file-tree/projects',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${PREVIEW_COOKIE_MAX_AGE_SECONDS}`,
  ];
  if (isSecure) {
    segments.push('Secure');
  }
  return segments.join('; ');
};

// JWT authentication middleware
const authenticateToken = async (req, res, next) => {
  // Platform mode:  use single database user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (!user) {
        return res.status(500).json({ error: 'Platform mode: No user found in database' });
      }
      req.user = user;
      return next();
    } catch (error) {
      console.error('Platform mode error:', error);
      return res.status(500).json({ error: 'Platform mode: Failed to fetch user' });
    }
  }

  const previewRequest = isFilePreviewRequest(req);

  // Normal OSS JWT validation
  const authHeader = req.headers['authorization'];
  let token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  // Also check query param for SSE endpoints (EventSource can't set headers)
  // and initial HTML preview navigations.
  let authenticatedViaQueryToken = false;
  if (!token && req.query.token) {
    token = req.query.token;
    authenticatedViaQueryToken = true;
  }

  // Only read-only file preview requests accept the scoped preview cookie so
  // relative HTML assets authenticate without granting API-wide cookie auth.
  if (!token && previewRequest) {
    token = readCookieValue(req.headers['cookie'], PREVIEW_COOKIE_NAME);
  }

  if (!token) {
    res.setHeader('X-Auth-Error', 'invalid-token');
    return res.status(401).json({
      error: 'Access denied. No token provided.',
      code: 'AUTH_TOKEN_INVALID',
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);

    if (decoded.scope === PREVIEW_TOKEN_SCOPE && !previewRequest) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      return res.status(401).json({
        error: 'Invalid token scope',
        code: 'AUTH_TOKEN_INVALID',
      });
    }

    // Verify user still exists and is active
    const user = userDb.getUserById(decoded.userId);
    if (!user) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      return res.status(401).json({
        error: 'Invalid token. User not found.',
        code: 'AUTH_TOKEN_INVALID',
      });
    }

    // Mint a scoped HttpOnly cookie on initial `?token=` preview navigations so
    // all relative sub-resources (./app.js, ./style.css, ./data.json) load.
    if (previewRequest && authenticatedViaQueryToken && decoded.scope !== PREVIEW_TOKEN_SCOPE) {
      res.setHeader('Set-Cookie', buildPreviewCookieHeader(req, generatePreviewToken(user)));
    }

    // Auto-refresh: if token is past halfway through its lifetime, issue a new one
    if (decoded.scope !== PREVIEW_TOKEN_SCOPE && decoded.exp && decoded.iat) {
      const now = Math.floor(Date.now() / 1000);
      const halfLife = (decoded.exp - decoded.iat) / 2;
      if (now > decoded.iat + halfLife) {
        const newToken = generateToken(user);
        res.setHeader('X-Refreshed-Token', newToken);
      }
    }

    req.user = user;
    next();
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      res.setHeader('X-Auth-Error', 'session-expired');
      return res.status(401).json({
        error: 'Session expired. Please log in again.',
        code: 'AUTH_TOKEN_EXPIRED',
      });
    }

    console.warn(
      'Token verification failed:',
      error instanceof Error ? error.message : String(error),
    );
    res.setHeader('X-Auth-Error', 'invalid-token');
    return res.status(401).json({
      error: 'Invalid token',
      code: 'AUTH_TOKEN_INVALID',
    });
  }
};

// Generate JWT token
const generateToken = (user) => {
  return jwt.sign(
    {
      userId: user.id,
      username: user.username
    },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
};

// WebSocket authentication function
const authenticateWebSocket = (token) => {
  // Platform mode: bypass token validation, return first user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (user) {
        return { id: user.id, userId: user.id, username: user.username };
      }
      return null;
    } catch (error) {
      console.error('Platform mode WebSocket error:', error);
      return null;
    }
  }

  // Normal OSS JWT validation
  if (!token) {
    return null;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    // Verify user actually exists in database (matches REST authenticateToken behavior)
    const user = userDb.getUserById(decoded.userId);
    if (!user) {
      return null;
    }
    return { userId: user.id, username: user.username };
  } catch (error) {
    if (!(error instanceof jwt.TokenExpiredError)) {
      console.warn(
        'WebSocket token verification failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
    return null;
  }
};

export {
  validateApiKey,
  authenticateToken,
  generateToken,
  authenticateWebSocket,
  JWT_SECRET
};
