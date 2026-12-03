import { expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { downloadNodes } from '../src/subscription';

const certificate = process.env['TEST_TLS_CERT'];
const key = process.env['TEST_TLS_KEY'];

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
