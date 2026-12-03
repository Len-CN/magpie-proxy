import { readFile, rename, unlink, writeFile } from 'node:fs/promises';

export class ProxyError extends Error {}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function atomicJSON(path: string, value: unknown, previous?: string) {
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    if (previous !== undefined && (await readFile(path, 'utf8')) !== previous) {
      throw new ProxyError('Magpie 的供应商配置已变化，请重新读取后再设置。');
    }
    await rename(temp, path);
  } finally {
    await unlink(temp).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
  }
}

async function catalog(path: string) {
  let original: string;
  try {
    original = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return { original: '', root: {}, providers: [] };
    throw error;
  }
  const data: unknown = JSON.parse(original);
  if (!isRecord(data) || !Array.isArray(data.providers)) throw new ProxyError('无法读取 Magpie 供应商列表。');
  return { original, root: data, providers: data.providers };
}

export async function providerList(path: string, endpoint: string) {
  const { providers } = await catalog(path);
  return providers.flatMap((value: unknown) => {
    if (!isRecord(value) || typeof value.id !== 'string') return [];
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    return [{
      id: value.id,
      name: name || value.id,
      mode: value.proxy === endpoint ? 'proxy' : value.proxy === 'direct' ? 'direct' : 'existing',
      overrides: isRecord(value.accountProxies) && Object.values(value.accountProxies).some(Boolean),
    }];
  });
}

export async function setProvider(path: string, selection: { id: string; value: string }) {
  const { original, root, providers } = await catalog(path);
  if (!providers.some((value: unknown) => isRecord(value) && value.id === selection.id)) {
    throw new ProxyError('找不到已保存的供应商。请先在 Magpie 的供应商页面保存它。');
  }
  const next = providers.map((value: unknown) => isRecord(value) && value.id === selection.id
    ? { ...value, proxy: selection.value }
    : value);
  await atomicJSON(path, { ...root, providers: next }, original);
}
