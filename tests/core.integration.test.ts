import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { Core } from '../src/core';

const binary = process.env['TEST_MIHOMO'];

async function fixture(name: string) {
  let probes = 0;
  const origin = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname === '/probe') { probes++; await Bun.sleep(50); }
    return new Response(name);
  } });
  const proxy = createServer((_request, response) => response.end(name));
  proxy.on('connect', (_request, socket, head) => {
    const upstream = connect({ host: '127.0.0.1', port: origin.port ?? 0 });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error('无法获取测试节点端口。');
  return { port: address.port, get probes() { return probes; }, [Symbol.dispose]() { proxy.close(); void origin.stop(true); } };
}

test('切换出口后，新代理连接和恢复后的连接都使用选中的节点', async () => {
  if (!binary) throw new Error('请将 TEST_MIHOMO 设为 Mihomo 可执行文件的路径。');
  const dir = await mkdtemp(join(tmpdir(), 'magpie-mihomo-'));
  using first = await fixture('first');
  using second = await fixture('second');
  using proxyReservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  using controllerReservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const params = { binary, dir, proxyPort: proxyReservation.port, controllerPort: controllerReservation.port };
  if (!params.proxyPort || !params.controllerPort) throw new Error('无法为测试分配端口。');
  await Promise.all([proxyReservation.stop(), controllerReservation.stop()]);
  const core = new Core({ ...params, proxyPort: params.proxyPort, controllerPort: params.controllerPort });
  const restored = new Core({ ...params, proxyPort: params.proxyPort, controllerPort: params.controllerPort });
  const via = async (service: Core) => {
    const response = await fetch('http://magpie-proxy-fixture.invalid/', {
      proxy: service.endpoint, keepalive: false, signal: AbortSignal.timeout(3000),
    });
    return response.text();
  };
  try {
    await Bun.write(join(dir, 'profile.json'), JSON.stringify({
      selected: 'first',
      nodes: [first, second].map((server, index) => ({
        name: index === 0 ? 'first' : 'second', type: 'http', server: '127.0.0.1', port: server.port,
      })),
    }));
    await core.restore();
    expect(core.status.issue).toBe('');
    expect(await via(core)).toBe('first');
    expect(await core.delay('second', 'http://magpie-proxy-fixture.invalid/probe')).toBeGreaterThanOrEqual(45);
    expect(first.probes).toBe(0);
    expect(second.probes).toBeGreaterThan(0);
    expect(await via(core)).toBe('first');
    await core.select('second');
    expect(await via(core)).toBe('second');
    using direct = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('direct') });
    const route = async (service: Core) => (await fetch(direct.url, { proxy: service.endpoint, keepalive: false, signal: AbortSignal.timeout(3000) })).text();
    expect(await route(core)).toBe('second');
    await core.setEnabled(false);
    expect(await route(core)).toBe('direct');
    await core.stop();
    await restored.restore();
    expect(restored.status.issue).toBe('');
    expect(restored.status.enabled).toBe(false);
    expect(await route(restored)).toBe('direct');
    await restored.setEnabled(true);
    expect(await via(restored)).toBe('second');
  } finally {
    await Promise.all([core.stop(), restored.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
}, 25000);
