import { ProxyError, isRecord } from './storage';

export type Node = Readonly<Record<string, unknown> & { name: string; type: string }>;

const protocols = new Set(['ss', 'ssr', 'vmess', 'vless', 'trojan', 'hysteria', 'hysteria2', 'tuic', 'socks5', 'http', 'wireguard', 'anytls', 'snell', 'mieru', 'ssh']);

export function parseNodes(input: unknown): readonly Node[] {
  if (!isRecord(input) || !Array.isArray(input.proxies)) throw new ProxyError('需要包含内联 proxies 的 Clash/Mihomo YAML 订阅。');
  const names = new Set<string>();
  const nodes: Node[] = [];
  for (const item of input.proxies) {
    const value: unknown = item;
    if (!isRecord(value) || typeof value.type !== 'string' || !protocols.has(value.type)) continue;
    if (typeof value.name !== 'string' || !value.name.trim() || typeof value.server !== 'string' || !value.server.trim()) continue;
    const host = value.server.trim().replace(/\.$/, '').toLowerCase();
    if (host === 'invalid' || host.endsWith('.invalid')) continue;
    if (typeof value.port !== 'number' || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) continue;
    if (value['dialer-proxy'] || value.type === 'ssh' && value['private-key'] || /^(DIRECT|REJECT|REJECT-DROP|PASS|COMPATIBLE|GLOBAL|MAGPIE-EGRESS)$/i.test(value.name)) continue;
    if (names.has(value.name)) continue;
    names.add(value.name);
    nodes.push({ ...value, name: value.name, type: value.type });
    if (nodes.length > 2000) throw new ProxyError('订阅节点超过 2000 个。');
  }
  if (nodes.length === 0) throw new ProxyError('订阅没有可用的独立代理节点。');
  return nodes;
}

export async function readLimited(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) throw new ProxyError('响应没有正文。');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return text + decoder.decode();
      size += part.value.byteLength;
      if (size > limit) throw new ProxyError('正文超过允许的大小。');
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export const subscriptionLimit = 2 * 1024 * 1024;

export function parseSubscription(text: string) {
  let yaml: unknown;
  try {
    yaml = Bun.YAML.parse(text);
  } catch {
    throw new ProxyError('订阅不是有效的 Clash/Mihomo YAML。');
  }
  return parseNodes(yaml);
}

export function subscriptionProxy(option: unknown): string {
  if (option === undefined || option === '') return '';
  const url = typeof option === 'string' ? URL.parse(option) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.pathname !== '/' || url.search || url.hash) throw new ProxyError('订阅代理须为本机 HTTP 或 HTTPS 代理地址。');
  return url.href;
}

export async function downloadNodes(link: string, proxy = '') {
  const url = URL.parse(link);
  if (!url || url.protocol !== 'https:' || url.username || url.password) throw new ProxyError('请输入 HTTPS 订阅链接。');
  try {
    let target = url;
    let response: Response;
    for (let redirects = 0; ; redirects++) {
      response = await fetch(target, { proxy, headers: { 'User-Agent': 'clash.meta' }, redirect: 'manual', signal: AbortSignal.timeout(15000) });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('Location');
      await response.body?.cancel();
      if (redirects >= 5 || !location) throw new ProxyError('订阅重定向次数过多或缺少目标地址。');
      const next = URL.parse(location, target);
      if (!next || next.protocol !== 'https:' || next.username || next.password) throw new ProxyError('订阅只能重定向到 HTTPS 地址。');
      target = next;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status >= 300 && response.status < 400) throw new ProxyError('订阅服务器要求重定向。请使用最终 HTTPS 地址或导入 YAML 文件。');
      throw new ProxyError(`订阅服务器返回 HTTP ${response.status}。`);
    }
    return parseSubscription(await readLimited(response.body, subscriptionLimit));
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new ProxyError(proxy ? '经订阅代理下载超时。请检查客户端是否运行，或导入 YAML 文件。' : '直连下载订阅超时。请配置订阅代理，或导入 YAML 文件。');
    }
    throw new ProxyError(proxy ? '无法通过订阅代理下载。请检查客户端和代理端口。' : '无法直连下载订阅。请配置订阅代理，或导入 YAML 文件。');
  }
}
