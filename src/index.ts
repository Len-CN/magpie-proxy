import { join } from 'node:path';
import { Core } from './core';
import { isRecord, providerList, ProxyError, setProvider } from './storage';
import { readLimited, subscriptionDns, subscriptionLimit, subscriptionProxy } from './subscription';

const ui = join(import.meta.dir, '../ui');
const defaultPort = 35471;
const proxyPort = 35472;
const controllerPort = 35473;

function pagePort(opts: unknown) {
  const port = isRecord(opts) && (typeof opts.port === 'number' || typeof opts.port === 'string') ? Number(opts.port) : defaultPort;
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : defaultPort;
}

export async function providerProxy({ directory }: { directory: string }, options?: unknown) {
  const port = pagePort(options);
  const token = crypto.randomUUID();
  const providerPath = join(directory, 'providers.json');
  const binary = isRecord(options) && typeof options.mihomo === 'string' ? options.mihomo : 'mihomo';
  const core = new Core({ dir: join(directory, 'provider-proxy'), binary, proxyPort, controllerPort });
  const local = `127.0.0.1:${port}`;
  const responsePolicy = `default-src 'none'; script-src 'self' http://${local}; style-src 'self' http://${local}; connect-src 'self' http://${local}; base-uri 'none'; form-action 'none'`;
  const responseHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  const originHeaders = { ...responseHeaders, 'Access-Control-Allow-Origin': 'null', 'Access-Control-Allow-Headers': 'X-Proxy-Session, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  let busy = false;

  async function snapshot() {
    return { ...core.status, providers: await providerList(providerPath, core.endpoint) };
  }

  const server = Bun.serve({
    hostname: '127.0.0.1', port, idleTimeout: 45, maxRequestBodySize: subscriptionLimit,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.headers.get('Host') !== local) return new Response(null, { status: 403 });
      if (request.method === 'GET') {
        if (url.pathname === '/') {
          const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
          const html = (await Bun.file(join(ui, 'index.html')).text()).replace('__SESSION__', token).replace('__THEME__', theme);
          return new Response(html, { headers: { ...responseHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': responsePolicy } });
        }
        if (url.pathname === '/app.js' || url.pathname === '/style.css') {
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
        if (busy) return json({ error: '已有操作在执行，请稍后重试。' }, 409);
        busy = true;
        try {
          if (request.headers.get('Content-Type') === 'application/yaml') {
            await core.importFile(await readLimited(request.body, subscriptionLimit));
            return json(await snapshot());
          }
          const input: unknown = JSON.parse(await readLimited(request.body, 8192));
          if (!isRecord(input)) throw new ProxyError('无效的操作。');
          switch (input.action) {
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
  const startup = core.restore();
  process.once('exit', () => {
    server.stop(true);
    void core.stop();
  });
  return {};
}
