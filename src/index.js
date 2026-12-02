/**
 * Vehicle Diagnosis API (Cloudflare Workers + D1 + R2)
 *
 * Flow:
 *   1. App    -> POST /api/sessions                 (vehicle info + data)        [APP key]
 *   2. App    -> POST /api/sessions/:id/photos      (one photo per request)      [APP key]
 *   3. PC     -> GET  /api/sessions?status=pending  (poll for work)              [PC key]
 *   4. PC     -> GET  /api/sessions/:id             (full session + photo list)  [PC key / APP key]
 *   5. PC     -> GET  /api/sessions/:id/photos/:pid (download photo bytes)       [PC key / APP key]
 *   6. PC     -> POST /api/sessions/:id/claim       (mark processing)            [PC key]
 *   7. PC     -> POST /api/sessions/:id/result      (AI diagnosis JSON)          [PC key]
 *   8. App    -> GET  /api/sessions/:id/result      (report)                     [APP key / PC key]
 *
 * Auth: header  X-API-Key: <APP_API_KEY | PC_API_KEY>   (set via `wrangler secret put`)
 */

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };
const STATUSES = new Set(['pending', 'processing', 'done', 'failed']);

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env);
    } catch (err) {
      console.error('unhandled', err);
      return json({ error: 'internal_error', message: String(err?.message || err) }, 500);
    }
  },
};

// ---------- routing ----------

async function route(request, env) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (method === 'OPTIONS') return cors(new Response(null, { status: 204 }));

  if (path === '/' || path === '/api/health') {
    return json({ ok: true, service: 'vehicle-diagnosis-api', time: new Date().toISOString() });
  }

  // --- auth for everything under /api ---
  const role = authenticate(request, env);
  if (!role) return json({ error: 'unauthorized', message: 'missing or invalid X-API-Key' }, 401);

  const seg = path.split('/').filter(Boolean); // e.g. ['api','sessions',':id','photos',':pid']
  if (seg[0] !== 'api' || seg[1] !== 'sessions') return json({ error: 'not_found' }, 404);

  // /api/sessions
  if (seg.length === 2) {
    if (method === 'POST') return requireRole(role, ['app']) || createSession(request, env);
    if (method === 'GET') return listSessions(url, env);
    return methodNotAllowed();
  }

  const id = seg[2];

  // /api/sessions/:id
  if (seg.length === 3) {
    if (method === 'GET') return getSession(id, env, url);
    if (method === 'DELETE') return requireRole(role, ['app']) || deleteSession(id, env);
    return methodNotAllowed();
  }

  const sub = seg[3];

  // /api/sessions/:id/photos
  if (sub === 'photos' && seg.length === 4) {
    if (method === 'POST') return requireRole(role, ['app']) || uploadPhoto(request, id, env);
    if (method === 'GET') return listPhotos(id, env);
    return methodNotAllowed();
  }

  // /api/sessions/:id/photos/:pid
  if (sub === 'photos' && seg.length === 5) {
    if (method === 'GET') return downloadPhoto(id, seg[4], env);
    return methodNotAllowed();
  }

  // /api/sessions/:id/claim   (PC marks it processing)
  if (sub === 'claim' && seg.length === 4 && method === 'POST') {
    return requireRole(role, ['pc']) || claimSession(id, request, env);
  }

  // /api/sessions/:id/status  (generic status update)
  if (sub === 'status' && seg.length === 4 && method === 'POST') {
    return updateStatus(id, request, env);
  }

  // /api/sessions/:id/result
  if (sub === 'result' && seg.length === 4) {
    if (method === 'POST' || method === 'PUT') return requireRole(role, ['pc']) || saveResult(request, id, env);
    if (method === 'GET') return getResult(id, env);
    return methodNotAllowed();
  }

  return json({ error: 'not_found' }, 404);
}

// ---------- auth ----------

function authenticate(request, env) {
  const key = request.headers.get('x-api-key') || bearer(request);
  if (!key) return null;
  if (env.APP_API_KEY && safeEqual(key, env.APP_API_KEY)) return 'app';
  if (env.PC_API_KEY && safeEqual(key, env.PC_API_KEY)) return 'pc';
  return null;
}

function bearer(request) {
  const h = request.headers.get('authorization') || '';
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null;
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function requireRole(role, allowed) {
  return allowed.includes(role) ? null : json({ error: 'forbidden', message: `requires role: ${allowed.join('|')}` }, 403);
}

// ---------- sessions ----------

async function createSession(request, env) {
  const body = await readJson(request);
  if (!body) return json({ error: 'bad_request', message: 'JSON body required' }, 400);

  const id = crypto.randomUUID();
  const vehicle = JSON.stringify(body.vehicle ?? {});
  const data = JSON.stringify(body.data ?? {});
  const deviceId = typeof body.device_id === 'string' ? body.device_id : null;

  await env.DB.prepare(
    'INSERT INTO sessions (id, status, vehicle, data, device_id) VALUES (?, ?, ?, ?, ?)'
  ).bind(id, 'pending', vehicle, data, deviceId).run();

  return json({ id, status: 'pending', created_at: new Date().toISOString() }, 201);
}

async function listSessions(url, env) {
  const status = url.searchParams.get('status');
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 200);
  const deviceId = url.searchParams.get('device_id');

  let sql = 'SELECT id, status, vehicle, device_id, created_at, updated_at FROM sessions';
  const where = [];
  const binds = [];
  if (status) {
    if (!STATUSES.has(status)) return json({ error: 'bad_request', message: 'invalid status' }, 400);
    where.push('status = ?');
    binds.push(status);
  }
  if (deviceId) {
    where.push('device_id = ?');
    binds.push(deviceId);
  }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY created_at ASC LIMIT ?';
  binds.push(limit);

  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return json({ sessions: results.map(rowToSession) });
}

async function getSession(id, env, url) {
  const row = await env.DB.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first();
  if (!row) return json({ error: 'not_found' }, 404);

  const photos = await env.DB.prepare(
    'SELECT id, filename, content_type, size, created_at FROM photos WHERE session_id = ? ORDER BY created_at'
  ).bind(id).all();

  const result = await env.DB.prepare('SELECT result, worker_id, created_at FROM results WHERE session_id = ?')
    .bind(id).first();

  const base = `${url.origin}/api/sessions/${id}/photos/`;
  return json({
    ...rowToSession(row),
    data: parse(row.data),
    photos: photos.results.map((p) => ({ ...p, url: base + p.id })),
    result: result ? { ...parse(result.result), _worker_id: result.worker_id, _created_at: result.created_at } : null,
  });
}

async function deleteSession(id, env) {
  const photos = await env.DB.prepare('SELECT r2_key FROM photos WHERE session_id = ?').bind(id).all();
  await storage(env).remove(photos.results.map((p) => p.r2_key));
  await env.DB.batch([
    env.DB.prepare('DELETE FROM results WHERE session_id = ?').bind(id),
    env.DB.prepare('DELETE FROM photos WHERE session_id = ?').bind(id),
    env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(id),
  ]);
  return json({ ok: true });
}

async function claimSession(id, request, env) {
  const body = (await readJson(request)) || {};
  // Only claim if still pending -> avoids two PCs taking the same job
  const r = await env.DB.prepare(
    "UPDATE sessions SET status = 'processing', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND status = 'pending'"
  ).bind(id).run();
  if (!r.meta.changes) {
    const row = await env.DB.prepare('SELECT status FROM sessions WHERE id = ?').bind(id).first();
    if (!row) return json({ error: 'not_found' }, 404);
    return json({ error: 'conflict', message: `session is ${row.status}, not pending` }, 409);
  }
  return json({ id, status: 'processing', worker_id: body.worker_id ?? null });
}

async function updateStatus(id, request, env) {
  const body = await readJson(request);
  if (!body || !STATUSES.has(body.status)) return json({ error: 'bad_request', message: 'status must be one of ' + [...STATUSES].join('|') }, 400);
  const r = await env.DB.prepare(
    "UPDATE sessions SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?"
  ).bind(body.status, id).run();
  if (!r.meta.changes) return json({ error: 'not_found' }, 404);
  return json({ id, status: body.status });
}

// ---------- photos ----------

async function uploadPhoto(request, id, env) {
  const session = await env.DB.prepare('SELECT id FROM sessions WHERE id = ?').bind(id).first();
  if (!session) return json({ error: 'not_found', message: 'session not found' }, 404);

  const max = parseInt(env.MAX_PHOTO_BYTES || '20971520', 10);
  const ct = request.headers.get('content-type') || '';
  let bytes, filename, contentType;

  if (ct.startsWith('multipart/form-data')) {
    const form = await request.formData();
    const file = form.get('file') || form.get('photo');
    if (!(file instanceof File)) return json({ error: 'bad_request', message: 'multipart field "file" required' }, 400);
    filename = file.name || 'photo';
    contentType = file.type || 'application/octet-stream';
    bytes = await file.arrayBuffer();
  } else {
    // raw body: Content-Type: image/jpeg, optional X-Filename header
    filename = request.headers.get('x-filename') || 'photo';
    contentType = ct || 'application/octet-stream';
    bytes = await request.arrayBuffer();
  }

  if (!bytes.byteLength) return json({ error: 'bad_request', message: 'empty body' }, 400);
  if (bytes.byteLength > max) return json({ error: 'too_large', message: `max ${max} bytes` }, 413);

  const photoId = crypto.randomUUID();
  const ext = (filename.match(/\.[a-z0-9]{2,5}$/i) || [''])[0].toLowerCase();
  const key = `sessions/${id}/${photoId}${ext}`;

  await storage(env).put(key, bytes, contentType, { filename, session_id: id });
  await env.DB.prepare(
    'INSERT INTO photos (id, session_id, r2_key, filename, content_type, size) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(photoId, id, key, filename, contentType, bytes.byteLength).run();

  return json({ id: photoId, session_id: id, filename, content_type: contentType, size: bytes.byteLength }, 201);
}

async function listPhotos(id, env) {
  const { results } = await env.DB.prepare(
    'SELECT id, filename, content_type, size, created_at FROM photos WHERE session_id = ? ORDER BY created_at'
  ).bind(id).all();
  return json({ photos: results });
}

async function downloadPhoto(id, photoId, env) {
  const row = await env.DB.prepare('SELECT r2_key, filename, content_type FROM photos WHERE id = ? AND session_id = ?')
    .bind(photoId, id).first();
  if (!row) return json({ error: 'not_found' }, 404);

  const obj = await storage(env).get(row.r2_key);
  if (!obj) return json({ error: 'not_found', message: 'object missing in storage' }, 404);

  const headers = new Headers();
  if (obj.etag) headers.set('etag', obj.etag);
  headers.set('content-type', row.content_type || 'application/octet-stream');
  headers.set('content-disposition', `inline; filename="${encodeURIComponent(row.filename || 'photo')}"`);
  headers.set('cache-control', 'private, max-age=3600');
  return cors(new Response(obj.body, { headers }));
}

// ---------- results ----------

async function saveResult(request, id, env) {
  const body = await readJson(request);
  if (!body) return json({ error: 'bad_request', message: 'JSON body required' }, 400);

  const session = await env.DB.prepare('SELECT id FROM sessions WHERE id = ?').bind(id).first();
  if (!session) return json({ error: 'not_found', message: 'session not found' }, 404);

  const workerId = typeof body.worker_id === 'string' ? body.worker_id : null;
  const result = body.result ?? body; // accept {result:{...}} or the report object itself
  const status = body.status && STATUSES.has(body.status) ? body.status : 'done';

  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO results (session_id, result, worker_id) VALUES (?, ?, ?) ' +
      'ON CONFLICT(session_id) DO UPDATE SET result = excluded.result, worker_id = excluded.worker_id, ' +
      "created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')"
    ).bind(id, JSON.stringify(result), workerId),
    env.DB.prepare(
      "UPDATE sessions SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?"
    ).bind(status, id),
  ]);

  return json({ session_id: id, status }, 201);
}

async function getResult(id, env) {
  const row = await env.DB.prepare(
    'SELECT s.status, r.result, r.worker_id, r.created_at FROM sessions s LEFT JOIN results r ON r.session_id = s.id WHERE s.id = ?'
  ).bind(id).first();
  if (!row) return json({ error: 'not_found' }, 404);
  if (!row.result) return json({ session_id: id, status: row.status, result: null }, 202); // not ready yet
  return json({ session_id: id, status: row.status, worker_id: row.worker_id, created_at: row.created_at, result: parse(row.result) });
}

// ---------- photo storage (R2 preferred, KV fallback) ----------

function storage(env) {
  if (env.PHOTOS) {
    return {
      kind: 'r2',
      put: (key, bytes, contentType, meta) =>
        env.PHOTOS.put(key, bytes, { httpMetadata: { contentType }, customMetadata: meta }),
      get: async (key) => {
        const o = await env.PHOTOS.get(key);
        return o ? { body: o.body, etag: o.httpEtag } : null;
      },
      remove: async (keys) => { if (keys.length) await env.PHOTOS.delete(keys); },
    };
  }
  if (env.PHOTOS_KV) {
    return {
      kind: 'kv',
      put: (key, bytes, contentType, meta) =>
        env.PHOTOS_KV.put(key, bytes, { metadata: { contentType, ...meta } }),
      get: async (key) => {
        const body = await env.PHOTOS_KV.get(key, { type: 'stream' });
        return body ? { body, etag: null } : null;
      },
      remove: async (keys) => { await Promise.all(keys.map((k) => env.PHOTOS_KV.delete(k))); },
    };
  }
  throw new Error('no photo storage bound (PHOTOS r2 or PHOTOS_KV kv)');
}

// ---------- helpers ----------

function rowToSession(row) {
  return {
    id: row.id,
    status: row.status,
    vehicle: parse(row.vehicle),
    device_id: row.device_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parse(s) {
  try { return s == null ? null : JSON.parse(s); } catch { return s; }
}

async function readJson(request) {
  try {
    const text = await request.text();
    if (!text.trim()) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function json(obj, status = 200) {
  return cors(new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS }));
}

function methodNotAllowed() {
  return json({ error: 'method_not_allowed' }, 405);
}

function cors(res) {
  res.headers.set('access-control-allow-origin', '*');
  res.headers.set('access-control-allow-methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.headers.set('access-control-allow-headers', 'content-type,x-api-key,x-filename,authorization');
  return res;
}
