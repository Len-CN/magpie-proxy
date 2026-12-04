import { join } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { atomicJSON, isMissing, isRecord, ProxyError } from './storage';
import { downloadNodes, parseNodes, parseSubscription } from './subscription';
import type { Node, SubscriptionResolution } from './subscription';

const group = 'MAGPIE-EGRESS';
type Profile = { readonly nodes: readonly Node[]; readonly selected: string; readonly enabled: boolean };

function outbound(profile: Profile) { return profile.enabled ? profile.selected : 'DIRECT'; }

async function checkPort(port: number) {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once('error', () => reject(new ProxyError(`本机端口 ${port} 已被占用或无法打开。`)));
    listener.listen(port, '127.0.0.1', () => listener.close(error => error ? reject(error) : resolve()));
  });
}

export class Core {
  readonly endpoint: string;
  private readonly secret = crypto.randomUUID();
  private readonly configPath: string;
  private readonly profilePath: string;
  private profile: Profile | undefined;
  private child: Bun.Subprocess<'ignore', 'ignore', 'ignore'> | undefined;
  private running = false;
  issue = '';

  constructor(private readonly data: { dir: string; binary: string; proxyPort: number; controllerPort: number }) {
    this.endpoint = `http://127.0.0.1:${data.proxyPort}`;
    this.configPath = join(data.dir, 'mihomo.json');
    this.profilePath = join(data.dir, 'profile.json');
  }

  get status() {
    return { nodes: this.profile?.nodes.map(n => n.name) ?? [], selected: this.profile?.selected ?? '', enabled: this.profile?.enabled ?? false, ready: this.running, issue: this.issue };
  }

  setBinary(binary: string) {
    this.data.binary = binary;
  }

  async restore() {
    await mkdir(this.data.dir, { recursive: true, mode: 0o700 });
    try {
      const value: unknown = JSON.parse(await readFile(this.profilePath, 'utf8'));
      if (!isRecord(value) || typeof value.selected !== 'string') throw new ProxyError('已保存的节点配置无效。');
      const nodes = parseNodes({ proxies: value.nodes });
      if (!nodes.some(n => n.name === value.selected)) throw new ProxyError('已保存的出口节点不存在。');
      if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new ProxyError('已保存的代理开关无效。');
      this.profile = { nodes, selected: value.selected, enabled: value.enabled ?? true };
      await this.start(this.profile);
    } catch (error) {
      if (!isMissing(error)) this.issue = error instanceof ProxyError ? error.message : '无法恢复本地节点配置。';
    }
  }

  async import(link: string, proxy = '', resolver?: SubscriptionResolution) {
    await this.apply(await downloadNodes(link, proxy, resolver));
  }

  async importFile(text: string) {
    await this.apply(parseSubscription(text));
  }

  private async apply(nodes: readonly Node[]) {
    const first = nodes[0];
    if (!first) throw new ProxyError('订阅没有可用节点。');
    const previous = this.profile;
    const selected = nodes.find(n => n.name === previous?.selected)?.name ?? first.name;
    const next = { nodes, selected, enabled: previous?.enabled ?? true };
    await this.stop();
    try {
      await this.start(next);
      await atomicJSON(this.profilePath, next);
      this.profile = next;
      this.issue = '';
    } catch (error) {
      await this.stop();
      if (previous) {
        try {
          await this.start(previous);
        } catch (rollback) {
          this.issue = rollback instanceof ProxyError ? rollback.message : '无法恢复旧的代理配置。';
        }
      }
      throw error;
    }
  }

  async select(name: string) {
    const profile = this.profile;
    if (!this.running || !profile?.nodes.some(node => node.name === name)) throw new ProxyError('该节点不可选。');
    await this.change(profile, { ...profile, selected: name });
  }

  async setEnabled(enabled: boolean) {
    const profile = this.profile;
    if (!this.running || !profile) throw new ProxyError('请先导入订阅并启动 Mihomo。');
    if (enabled !== profile.enabled) await this.change(profile, { ...profile, enabled });
  }

  private async change(profile: Profile, next: Profile) {
    await this.choose(outbound(next));
    try {
      await atomicJSON(this.profilePath, next);
      this.profile = next;
    } catch (error) {
      try {
        await this.choose(outbound(profile));
      } catch (rollback) {
        await this.stop();
        this.issue = rollback instanceof ProxyError ? rollback.message : '无法恢复已保存的节点。';
      }
      throw error;
    }
  }

  async delay(name: string, target = 'https://www.gstatic.com/generate_204') {
    if (!this.running || !this.profile?.nodes.some(node => node.name === name)) throw new ProxyError('该节点不可测试。');
    const query = new URLSearchParams({ url: target, timeout: '5000', expected: '200-299' });
    const response = await this.api(`/proxies/${encodeURIComponent(name)}/delay?${query}`, { signal: AbortSignal.timeout(6500) });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 503 || response.status === 504) return null;
      throw new ProxyError('Mihomo 未能完成延迟测试。');
    }
    const result: unknown = await response.json();
    if (!isRecord(result) || typeof result.delay !== 'number' || !Number.isSafeInteger(result.delay) || result.delay < 0) throw new ProxyError('Mihomo 返回的延迟无效。');
    return result.delay;
  }

  private api(path: string, init: RequestInit = {}) {
    return fetch(`http://127.0.0.1:${this.data.controllerPort}${path}`, {
      ...init, headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/json' },
      signal: init.signal ?? AbortSignal.timeout(750), proxy: '', redirect: 'error',
    });
  }

  private async choose(name: string) {
    const response = await this.api(`/proxies/${group}`, { method: 'PUT', body: JSON.stringify({ name }) });
    await response.body?.cancel();
    if (response.status !== 204) throw new ProxyError('Mihomo 未接受所选节点。');
  }

  private async start(profile: Profile) {
    const binary = Bun.which(this.data.binary);
    if (!binary) throw new ProxyError('找不到 Mihomo。请安装核心并加入 PATH，再重启 Magpie。');
    await Promise.all([checkPort(this.data.proxyPort), checkPort(this.data.controllerPort)]);
    await atomicJSON(this.configPath, {
      'mixed-port': this.data.proxyPort,
      'allow-lan': false,
      'bind-address': '127.0.0.1',
      'external-controller': `127.0.0.1:${this.data.controllerPort}`,
      secret: this.secret,
      mode: 'rule',
      proxies: profile.nodes,
      profile: { 'store-selected': false },
      'proxy-groups': [{ name: group, type: 'select', proxies: [...new Set([outbound(profile), ...profile.nodes.map(n => n.name), 'DIRECT'])] }],
      rules: [`MATCH,${group}`],
    });
    const child = Bun.spawn([binary, '-d', this.data.dir, '-f', this.configPath], { env: process.env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true });
    this.child = child;
    void child.exited.then(() => {
      if (this.child !== child) return;
      this.running = false;
      this.issue = 'Mihomo 已退出。请检查配置和端口后重新导入。';
    });
    try {
      const deadline = Date.now() + 7000;
      while (child.exitCode === null && Date.now() < deadline) {
        try {
          await this.choose(outbound(profile));
          this.running = true;
          this.issue = '';
          return;
        } catch (error) {
          if (error instanceof ProxyError) throw error;
          if (!(error instanceof Error)) throw error;
        }
        await Bun.sleep(100);
      }
      throw new ProxyError('Mihomo 未能启动。请检查订阅节点和本机端口是否被占用。');
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop() {
    const child = this.child;
    this.child = undefined;
    this.running = false;
    if (child && child.exitCode === null) {
      child.kill();
      await child.exited;
    }
  }
}
