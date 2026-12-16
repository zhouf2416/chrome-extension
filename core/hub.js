/**
 * hub.js —— AI Hub 客户端
 *
 * 浏览器扩展不直接持有任何模型密钥，只调本地网关（默认 http://127.0.0.1:3010）：
 *   GET  /api/health          健康检查
 *   GET  /api/services        服务列表（含模型、协议、是否配置密钥）
 *   POST /gateway/<id>/chat/completions   OpenAI 兼容对话，支持 SSE
 *   POST /api/tools/search     网络搜索（密钥由 Hub 托管）
 */

import { getSettings } from './store.js';

export class HubError extends Error {
  constructor(message, { status = 0, code = '' } = {}) {
    super(message);
    this.name = 'HubError';
    this.status = status;
    this.code = code;
  }
}

function baseUrl(settings) {
  return String(settings.hub.baseUrl || '').trim().replace(/\/+$/, '');
}

function buildHeaders(settings, extra = {}) {
  const headers = { 'x-hub-caller': 'browser-assistant', ...extra };
  if (settings.hub.token) headers['x-hub-token'] = settings.hub.token;
  return headers;
}

async function toError(response) {
  let detail = '';
  try {
    const data = await response.clone().json();
    detail = data?.error?.message || data?.message || data?.error || '';
  } catch {
    detail = '';
  }

  if (response.status === 401) {
    return new HubError('AI Hub 开启了访问令牌：请在设置里填入网关令牌', { status: 401, code: 'hub_auth' });
  }
  if (response.status === 404) {
    return new HubError(detail || '服务不存在（服务 ID 可能已被删除）', { status: 404, code: 'not_found' });
  }
  return new HubError(detail || `AI Hub 返回 HTTP ${response.status}`, { status: response.status });
}

async function request(path, { method = 'GET', body, signal, settings } = {}) {
  const config = settings ?? (await getSettings());
  const url = `${baseUrl(config)}${path}`;
  const init = { method, signal, headers: buildHeaders(config) };

  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }

  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new HubError(`连接不上 AI Hub（${baseUrl(config)}），确认服务已启动`, { code: 'network' });
  }

  if (!response.ok) throw await toError(response);
  return response;
}

/* ---------------- 基础能力 ---------------- */

// 启动时的探活和「面板变为可见」可能同时触发，合并成一个请求
let healthTask = null;

export function health() {
  if (healthTask) return healthTask;
  healthTask = request('/api/health', { signal: AbortSignal.timeout(2500) })
    .then((response) => response.json())
    .finally(() => {
      healthTask = null;
    });
  return healthTask;
}

/*
 * 服务列表在多个模块里都要用，而且同一时刻可能被并发请求。
 * 缓存 30 秒 + 复用进行中的请求，避免每切一个 Tab 都重新打一次 /api/services。
 */
const SERVICES_TTL = 30_000;
// 面板每次打开都是新页面，内存缓存带不过去；上一次的服务列表放 session，
// 这样第二次打开、或者 Hub 这一会儿没响应，下拉框也能立刻有内容。
const SERVICES_CACHE_KEY = 'assistant.servicesCache';
const SERVICES_CACHE_TTL = 3 * 60_000;
let servicesCache = null; // { key, at, services }
let servicesTask = null; // { key, promise }

function servicesKey(config) {
  return `${baseUrl(config)}\n${config.hub.token || ''}`;
}

async function readServicesCache(key, maxAge) {
  try {
    const stored = await chrome.storage.session.get(SERVICES_CACHE_KEY);
    const cache = stored?.[SERVICES_CACHE_KEY];
    if (!cache || cache.key !== key || !Array.isArray(cache.services)) return null;
    if (Date.now() - Number(cache.at || 0) > maxAge) return null;
    return cache.services;
  } catch {
    // 没有 session storage 时当作没有缓存
    return null;
  }
}

function writeServicesCache(key, services) {
  try {
    chrome.storage.session.set({ [SERVICES_CACHE_KEY]: { key, at: Date.now(), services } }).catch(() => {});
  } catch {
    /* 同上，缓存写不进去不影响本次结果 */
  }
}

export async function listServices({ maxAge = SERVICES_TTL } = {}) {
  const config = await getSettings();
  const key = servicesKey(config);

  if (servicesCache && servicesCache.key === key && Date.now() - servicesCache.at < maxAge) {
    return servicesCache.services;
  }
  if (servicesTask && servicesTask.key === key) return servicesTask.promise;

  if (maxAge > 0) {
    const cached = await readServicesCache(key, Math.max(maxAge, SERVICES_CACHE_TTL));
    if (cached) {
      servicesCache = { key, at: Date.now(), services: cached };
      return cached;
    }
  }

  const task = { key, promise: null };
  task.promise = request('/api/services', { signal: AbortSignal.timeout(3000), settings: config })
    .then((response) => response.json())
    .then((data) => {
      const services = Array.isArray(data?.services) ? data.services : [];
      servicesCache = { key, at: Date.now(), services };
      writeServicesCache(key, services);
      return services;
    })
    .finally(() => {
      if (servicesTask === task) servicesTask = null;
    });

  servicesTask = task;
  return task.promise;
}

export async function chatServices() {
  const services = await listServices();
  return services.filter((item) => item.type === 'chat' && item.enabled !== false);
}

export async function searchServices() {
  const services = await listServices();
  return services.filter((item) => item.type === 'search' && item.enabled !== false);
}

/* ---------------- 对话 ---------------- */

/**
 * 流式对话。onDelta 收到增量文本，onReasoning 收到思考过程（模型支持时）。
 * 返回完整文本，便于调用方落库。
 */
export async function chatStream({
  serviceId,
  messages,
  temperature = 0.7,
  maxTokens,
  signal,
  onDelta,
  onReasoning,
}) {
  const response = await request(`/gateway/${encodeURIComponent(serviceId)}/chat/completions`, {
    method: 'POST',
    signal,
    body: { messages, stream: true, temperature, ...(maxTokens ? { max_tokens: maxTokens } : {}) },
  });

  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream')) {
    // 上游忽略了 stream 参数，退回一次性 JSON
    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content ?? '';
    if (content) onDelta?.(content);
    return content;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';

  const consume = (rawEvent) => {
    for (const line of rawEvent.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;

      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }

      const failure = json?.error;
      if (failure) {
        throw new HubError(failure.message || '上游返回错误', { code: 'upstream' });
      }

      const delta = json?.choices?.[0]?.delta ?? {};
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (reasoning) onReasoning?.(reasoning);
      if (delta.content) {
        content += delta.content;
        onDelta?.(delta.content);
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');

    let boundary;
    while ((boundary = buffer.indexOf('\n\n')) !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      consume(raw);
    }
  }
  if (buffer.trim()) consume(buffer);

  return content;
}

/** 一次性对话（查词、短改写这类不需要流式的场景） */
export async function chatOnce({ serviceId, messages, temperature = 0.3, maxTokens, signal }) {
  const response = await request(`/gateway/${encodeURIComponent(serviceId)}/chat/completions`, {
    method: 'POST',
    signal,
    body: { messages, stream: false, temperature, ...(maxTokens ? { max_tokens: maxTokens } : {}) },
  });
  const data = await response.json();
  return data?.choices?.[0]?.message?.content ?? '';
}

/* ---------------- 工具 ---------------- */

export async function search({ query, serviceId, count = 8, needContent = false, signal }) {
  const body = { query, count, needContent };
  if (serviceId) body.serviceId = serviceId;
  const response = await request('/api/tools/search', { method: 'POST', body, signal });
  const data = await response.json();
  return {
    results: Array.isArray(data?.results) ? data.results : [],
    serviceName: data?.serviceName ?? '',
    latencyMs: data?.latencyMs ?? 0,
  };
}

export async function fetchUrl({ url, serviceId, signal }) {
  const body = { url };
  if (serviceId) body.serviceId = serviceId;
  const response = await request('/api/tools/fetch', { method: 'POST', body, signal });
  const data = await response.json();
  return data?.content ?? data?.text ?? '';
}
