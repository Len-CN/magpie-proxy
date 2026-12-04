import { expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { downloadNodes } from '../src/subscription';

const certificate = process.env['TEST_TLS_CERT'];
const key = process.env['TEST_TLS_KEY'];

test('首个 DNS 地址不可用时尝试下一个，仍校验原域名证书', async () => {
  if (!certificate || !key) throw new Error('测试需要 TEST_TLS_CERT 和 TEST_TLS_KEY。');
  const requests: { host: string | null; path: string }[] = [];
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    tls: { cert: Bun.file(certificate), key: Bun.file(key) },
    fetch(request) {
      const url = new URL(request.url);
      requests.push({ host: request.headers.get('host'), path: url.pathname + url.search });
      if (url.pathname === '/dns-query') return Response.json({ Status: 0, Answer: [
        { type: 1, data: '127.0.0.2' },
        { type: 1, data: '127.0.0.1' },
      ] });
      return new Response('proxies:\n  - {name: dns-node, type: http, server: 127.0.0.1, port: 1}\n');
    },
  });
  const resolver = new URL(`https://127.0.0.1:${server.port}/dns-query`);

  const target = `https://subscription.example.test:${server.port}/sample?key=fixture`;
  const nodes = await downloadNodes(target, '', resolver);
  expect(nodes.map(node => node.name)).toEqual(['dns-node']);
  await expect(downloadNodes(`https://unrelated.example.test:${server.port}/sample`, '', resolver)).rejects.toThrow();
  expect(requests).toEqual([
    { host: `127.0.0.1:${server.port}`, path: '/dns-query?name=subscription.example.test&type=A' },
    { host: `subscription.example.test:${server.port}`, path: '/sample?key=fixture' },
    { host: `127.0.0.1:${server.port}`, path: '/dns-query?name=unrelated.example.test&type=A' },
  ]);

  requests.length = 0;
  const pinned = await downloadNodes(target, '', { dns: resolver, hosts: { 'subscription.example.test': ['127.0.0.1'] } });
  expect(pinned.map(node => node.name)).toEqual(['dns-node']);
  expect(requests).toEqual([{ host: `subscription.example.test:${server.port}`, path: '/sample?key=fixture' }]);
});

test('经本机 HTTP CONNECT 代理跟随 HTTPS 订阅重定向', async () => {
  if (!certificate || !key) throw new Error('测试需要 TEST_TLS_CERT 和 TEST_TLS_KEY。');
  const target = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    tls: { cert: Bun.file(certificate), key: Bun.file(key) },
    fetch(request) {
      if (new URL(request.url).pathname === '/start') return new Response(null, { status: 302, headers: { Location: '/subscription' } });
      return new Response('proxies:\n  - {name: redirected-node, type: http, server: 127.0.0.1, port: 1}\n');
    },
  });
  const proxy = createServer();
  proxy.on('connect', (request, socket, head) => {
    const url = new URL(`http://${request.url}`);
    if (url.hostname !== '127.0.0.1' || Number(url.port) !== target.port) {
      socket.destroy();
      return;
    }
    const upstream = connect({ host: url.hostname, port: target.port });
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  try {
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('测试代理未监听。');
    const nodes = await downloadNodes(`https://127.0.0.1:${target.port}/start`, `http://127.0.0.1:${address.port}`);
    expect(nodes.map(node => node.name)).toEqual(['redirected-node']);
  } finally {
    await Promise.all([target.stop(true), new Promise<void>(resolve => proxy.close(() => resolve()))]);
  }
});

test('较慢的首个订阅地址在备用地址无响应时仍能完成下载', async () => {
  if (!certificate || !key) throw new Error('测试需要 TEST_TLS_CERT 和 TEST_TLS_KEY。');
  const tls = { cert: Bun.file(certificate), key: Bun.file(key) };
  const first = Bun.serve({ hostname: '127.0.0.1', port: 0, tls, async fetch() {
    // 模拟超过旧版首地址 3.5 秒时限的 TLS 上游响应。
    await Bun.sleep(4000);
    return new Response('proxies:\n  - {name: slow-node, type: http, server: localhost, port: 8080}');
  } });
  try {
    const nodes = await downloadNodes(`https://subscription.example.test:${first.port}/`, '', { hosts: { 'subscription.example.test': ['127.0.0.1', '127.0.0.2'] } });
    expect(nodes.map(n => n.name)).toEqual(['slow-node']);
  } finally { await first.stop(true); }
});
