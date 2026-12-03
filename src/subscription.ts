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

export async function downloadNodes(link: string) {
  const url = URL.parse(link);
  if (!url || url.protocol !== 'https:' || url.username || url.password) throw new ProxyError('请输入 HTTPS 订阅链接。');
  try {
    const response = await fetch(url, { headers: { 'User-Agent': 'clash.meta' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProxyError(`订阅服务器返回 HTTP ${response.status}。`);
    }
    return parseNodes(Bun.YAML.parse(await readLimited(response.body, 2 * 1024 * 1024)));
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw new ProxyError('下载订阅超时。请检查本机能否访问订阅站点。');
    if (error instanceof SyntaxError) throw new ProxyError('订阅不是有效的 Clash/Mihomo YAML。');
    throw new ProxyError('无法下载或解析订阅（不跟随重定向）。');
  }
}
