import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Core } from './core';
import { atomicJSON, isMissing, isRecord, providerList, ProxyError, setProvider } from './storage';
import { readLimited, subscriptionDns, subscriptionLimit, subscriptionProxy } from './subscription';

const ui = join(import.meta.dir, '../ui');
const defaultPort = 35471;
const proxyPort = 35472;
const controllerPort = 35473;

function pagePort(opts: unknown) {
  if (!isRecord(opts) || opts.port === undefined || opts.port === '') return defaultPort;
  const port = Number(opts.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === proxyPort || port === controllerPort) throw new ProxyError('页面服务端口须为 1 至 65535 的整数，且不能使用 Mihomo 的 35472 或 35473。');
  return port;
}

type PageService = Awaited<ReturnType<typeof startService>>;
const services = new Map<string, Promise<PageService>>();

export async function providerProxy({ directory }: { directory: string }, options?: unknown) {
  const port = pagePort(options);
  const previous = services.get(directory);
  const next = (async () => {
    const active = await previous;
    if (active?.port === port && !active.closed) { active.configure(options); return active; }
    if (active) await active.close();
    return startService(directory, port, options);
  })();
  services.set(directory, next);
  try {
    await next;
  } catch (error) {
    if (services.get(directory) === next) services.delete(directory);
    throw error;
  }
  return {};
}

async function startService(directory: string, port: number, initialOptions: unknown) {
  let options = initialOptions;
  const token = crypto.randomUUID();
  const providerPath = join(directory, 'providers.json');
  const binary = isRecord(options) && typeof options.mihomo === 'string' ? options.mihomo : 'mihomo';
  const core = new Core({ dir: join(directory, 'provider-proxy'), binary, proxyPort, controllerPort });
  const local = `127.0.0.1:${port}`;
  const stateDir = join(directory, 'provider-proxy');
  const lease = join(stateDir, `page-${port}.json`);
  const leaseKey = crypto.randomUUID();
  const proof = (key: string, nonce: string) => createHmac('sha256', key).update(`release:${local}:${nonce}`).digest('hex');
  const responsePolicy = `default-src 'none'; script-src 'self' http://${local}; style-src 'self' http://${local}; connect-src 'self' http://${local}; base-uri 'none'; form-action 'none'`;
  const responseHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  const originHeaders = { ...responseHeaders, 'Access-Control-Allow-Origin': 'null', 'Access-Control-Allow-Headers': 'X-Proxy-Session, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  let busy = false;
  let probes = 0;
  let closing = false;
  let ready = false;

  async function snapshot() {
    return { ...core.status, providers: await providerList(providerPath, core.endpoint) };
  }

  const listen = () => Bun.serve({
    hostname: '127.0.0.1', port, idleTimeout: 45, maxRequestBodySize: subscriptionLimit,
    async fetch(request) {
      if (closing || !ready) return new Response(null, { status: 503 });
      const url = new URL(request.url);
      if (request.headers.get('Host') !== local) return new Response(null, { status: 403 });
      if (url.pathname === '/_handoff' && request.method === 'POST' && !request.headers.has('Origin')) {
        const nonce = request.headers.get('X-Handoff-Nonce') ?? '';
        const signature = request.headers.get('X-Handoff-Proof') ?? '';
        if (!/^[\da-f-]{36}$/.test(nonce) || !/^[\da-f]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(signature), Buffer.from(proof(leaseKey, nonce)))) return new Response(null, { status: 403 });
        if (busy || probes) return new Response(null, { status: 409 });
        closing = true;
        setTimeout(() => { void close(); }, 0);
        return new Response(null, { status: 202 });
      }
      if (request.method === 'GET') {
        if (url.pathname === '/') {
          const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
          const html = (await Bun.file(join(ui, 'index.html')).text()).replace('__SESSION__', token).replace('__THEME__', theme);
          return new Response(html, { headers: { ...responseHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': responsePolicy } });
        }
        if (['/app.js', '/style.css', '/magpie-base.css'].includes(url.pathname)) {
          return new Response(Bun.file(join(ui, url.pathname.slice(1))), { headers: originHeaders });
        }
      }
      if (url.pathname !== '/api') return new Response(null, { status: 404, headers: responseHeaders });
      const origin = request.headers.get('Origin');
      if (origin && origin !== 'null' && origin !== `http://${local}`) return new Response(null, { status: 403 });
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: originHeaders });
      if (request.headers.get('X-Proxy-Session') !== token) return new Response(null, { status: 403 });
      const json = (value: unknown, status = 200) => Response.json(value, { status, headers: originHeaders });
      try {
        await startup;
        if (request.method === 'GET') return json(await snapshot());
        if (request.method !== 'POST') return json({ error: '方法不受支持。' }, 405);
        const yaml = request.headers.get('Content-Type') === 'application/yaml';
        const input: unknown = yaml ? null : JSON.parse(await readLimited(request.body, 8192));
        if (isRecord(input) && input.action === 'delay') {
          if (busy || probes >= 4 || closing) return json({ error: '已有操作在执行，请稍后重试。' }, 409);
          if (typeof input.node !== 'string') throw new ProxyError('请选择节点。');
          probes++;
          try { return json({ node: input.node, delay: await core.delay(input.node) }); }
          finally { probes--; }
        }
        if (busy || probes || closing) return json({ error: '已有操作在执行，请稍后重试。' }, 409);
        busy = true;
        try {
          if (yaml) {
            await core.importFile(await readLimited(request.body, subscriptionLimit));
            return json(await snapshot());
          }
          if (!isRecord(input)) throw new ProxyError('无效的操作。');
          switch (input.action) {
            case 'master':
              if (typeof input.enabled !== 'boolean') throw new ProxyError('请选择有效的总开关状态。');
              await core.setEnabled(input.enabled);
              break;
            case 'import':
              if (typeof input.link !== 'string') throw new ProxyError('请填写订阅链接。');
              await core.import(
                input.link.trim(),
                subscriptionProxy(isRecord(options) ? options.subscriptionProxy : undefined),
                isRecord(options) ? { dns: subscriptionDns(options.subscriptionDns), hosts: options.subscriptionHosts } : undefined,
              );
              break;
            case 'select':
              if (typeof input.node !== 'string') throw new ProxyError('请选择节点。');
              await core.select(input.node);
              break;
            case 'provider':
              if (typeof input.id !== 'string' || input.mode !== 'proxy' && input.mode !== 'direct') throw new ProxyError('请选择有效的供应商设置。');
              if (input.mode === 'proxy' && !core.status.ready) throw new ProxyError('先导入订阅并启动 Mihomo。');
              await setProvider(providerPath, { id: input.id, value: input.mode === 'proxy' ? core.endpoint : 'direct' });
              break;
            default:
              throw new ProxyError('无效的操作。');
          }
          return json(await snapshot());
        } finally {
          busy = false;
        }
      } catch (error) {
        return error instanceof ProxyError ? json({ error: error.message }, 400) : json({ error: '无法完成操作。请检查本机配置文件和代理内核。' }, 500);
      }
    },
  });
  const deadline = Date.now() + 4000;
  let offered = false;
  let server: ReturnType<typeof listen>;
  for (;;) {
    try {
      server = listen();
      break;
    } catch (error) {
      if (!isRecord(error) || error.code !== 'EADDRINUSE') throw error;
      if (!offered) {
        let old: unknown;
        try { old = await Bun.file(lease).json(); } catch (readError) {
          if (!isMissing(readError) && !(readError instanceof SyntaxError)) throw readError;
        }
        if (typeof old === 'string') {
          const nonce = crypto.randomUUID();
          const reply = await fetch(`http://${local}/_handoff`, { method: 'POST', proxy: '', redirect: 'error', signal: AbortSignal.timeout(500), headers: { 'X-Handoff-Nonce': nonce, 'X-Handoff-Proof': proof(old, nonce) } }).catch(() => undefined);
          await reply?.body?.cancel();
          offered = reply?.status !== 409;
        }
      }
      if (Date.now() >= deadline) throw new ProxyError(`页面服务端口 ${port} 被占用。请在插件选项中更改「页面服务端口」并重新加载。`);
      await Bun.sleep(150);
    }
  }
  try {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await atomicJSON(lease, leaseKey);
  } catch (error) {
    await server.stop(true);
    throw error;
  }
  const startup = core.restore();
  ready = true;
  const onExit = () => {
    void server.stop(true);
    void core.stop();
  };
  process.once('exit', onExit);
  async function close() {
    closing = true;
    await startup;
    while (busy || probes) await Bun.sleep(50);
    await core.stop();
    await server.stop(true);
    process.off('exit', onExit);
  }
  return { port, get closed() { return closing; }, close, configure(next: unknown) {
    options = next;
    core.setBinary(isRecord(next) && typeof next.mihomo === 'string' ? next.mihomo : 'mihomo');
  } };
}
