import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerProxy } from '../src/index';

test('外部进程持续占用页面端口时保留原服务并指明配置入口', async () => {
  using foreign = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('foreign') });
  const directory = await mkdtemp(join(tmpdir(), 'magpie-port-'));
  try {
    await expect(providerProxy({ directory }, { port: foreign.port })).rejects.toThrow(/页面服务端口.*被占用/);
    expect(await (await fetch(foreign.url, { proxy: '' })).text()).toBe('foreign');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('同进程重复加载复用页面会话，新宿主接管后旧宿主退出不影响新页面', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'magpie-handoff-'));
  using reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = reservation.port;
  await reservation.stop(true);
  const script = `import {providerProxy} from './src/index.ts'; const [directory,port]=JSON.parse(await Bun.stdin.text()); await providerProxy({directory},{port}); await providerProxy({directory},{port}); console.log('READY');`;
  const start = () => Bun.spawn([process.execPath, '-e', script], { env: process.env, stdin: new Blob([JSON.stringify([directory, port])]), stdout: 'pipe', stderr: 'ignore' });
  const session = async () => {
    const page = await (await fetch(`http://127.0.0.1:${port}/`, { proxy: '' })).text();
    const key = page.match(/name="proxy-session" content="([^"]+)"/)?.[1];
    if (!key) throw new Error('插件页没有会话');
    return key;
  };
  const first = start();
  let second: ReturnType<typeof start> | undefined;
  try {
    expect(new TextDecoder().decode((await first.stdout.getReader().read()).value).trim()).toBe('READY');
    const old = await session();
    second = start();
    expect(new TextDecoder().decode((await second.stdout.getReader().read()).value).trim()).toBe('READY');
    first.kill();
    await first.exited;
    const current = await session();
    expect(current).not.toBe(old);
    expect((await fetch(`http://127.0.0.1:${port}/api`, { proxy: '', headers: { 'X-Proxy-Session': current } })).status).toBe(200);
  } finally {
    first.kill(); second?.kill();
    await Promise.all([first.exited, second?.exited]);
    await rm(directory, { recursive: true, force: true });
  }
});
