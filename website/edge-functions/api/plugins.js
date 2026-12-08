const REGISTRY_KEY = 'plugin-registry:index:v1';
const MAX_INDEX_BYTES = 256 * 1024;

function jsonHeaders() {
  return {
    'content-type': 'application/json;charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: jsonHeaders(),
  });
}

function getKV(env) {
  return env?.STATS_KV ?? globalThis?.STATS_KV;
}

function getRegistryToken(env) {
  const token = env?.REGISTRY_TOKEN ?? globalThis?.REGISTRY_TOKEN;
  return typeof token === 'string' && token.length > 0 ? token : '';
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function extractBearerToken(request) {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function internalErrorResponse(err) {
  console.error('[api/plugins]', err instanceof Error ? err.message : err);
  return jsonResponse({ error: 'Internal server error' }, 500);
}

function validateIndex(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'Request body must be a JSON object';
  }
  if (body.schemaVersion !== 1) {
    return 'schemaVersion must be 1';
  }
  if (typeof body.updatedAt !== 'string' || body.updatedAt.trim().length === 0) {
    return 'updatedAt must be a non-empty string';
  }
  if (!Array.isArray(body.plugins) || body.plugins.length === 0) {
    return 'plugins must be a non-empty array';
  }
  for (let i = 0; i < body.plugins.length; i += 1) {
    const plugin = body.plugins[i];
    if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) {
      return `plugins[${i}] must be a JSON object`;
    }
    if (typeof plugin.id !== 'string' || plugin.id.trim().length === 0) {
      return `plugins[${i}].id must be a non-empty string`;
    }
    if (!Array.isArray(plugin.versions)) {
      return `plugins[${i}].versions must be an array`;
    }
  }
  if (body.bundles !== undefined && !Array.isArray(body.bundles)) {
    return 'bundles must be an array';
  }
  if (body.categories !== undefined && !Array.isArray(body.categories)) {
    return 'categories must be an array';
  }
  return '';
}

export async function onRequestGet({ env }) {
  try {
    const kv = getKV(env);
    if (!kv) {
      return jsonResponse({ error: 'KV not configured' }, 503);
    }

    const index = await kv.get(REGISTRY_KEY);
    if (index === null || index === undefined) {
      return jsonResponse({ error: 'No plugin registry published' }, 404);
    }

    return new Response(index, { headers: jsonHeaders() });
  } catch (err) {
    return internalErrorResponse(err);
  }
}

export async function onRequestPut({ request, env }) {
  try {
    const kv = getKV(env);
    if (!kv) {
      return jsonResponse({ error: 'KV not configured' }, 503);
    }

    const expectedToken = getRegistryToken(env);
    if (!expectedToken) {
      return jsonResponse({ error: 'Registry sync not configured' }, 403);
    }

    const providedToken = extractBearerToken(request);
    if (!constantTimeEqual(providedToken, expectedToken)) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, 400);
    }

    const validationError = validateIndex(body);
    if (validationError) {
      return jsonResponse({ error: validationError }, 400);
    }

    const index = JSON.stringify(body);
    const bytes = new TextEncoder().encode(index).byteLength;
    if (bytes > MAX_INDEX_BYTES) {
      return jsonResponse({ error: 'Plugin registry exceeds 256 KiB' }, 413);
    }

    await kv.put(REGISTRY_KEY, index);

    const releases = body.plugins.reduce(
      (total, plugin) => total + (Array.isArray(plugin?.versions) ? plugin.versions.length : 0),
      0,
    );
    return jsonResponse({
      ok: true,
      updatedAt: body.updatedAt,
      plugins: body.plugins.length,
      releases,
      bytes,
    });
  } catch (err) {
    return internalErrorResponse(err);
  }
}

export async function onRequestOptions() {
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
}
