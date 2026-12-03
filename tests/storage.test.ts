import { expect, test } from 'bun:test';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerList } from '../src/storage';

test('没有可见名称的供应商仍可用原 ID 识别', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'magpie-provider-list-'));
  const file = join(dir.path, 'providers.json');
  await Bun.write(file, JSON.stringify({ providers: [
    { id: 'alpha', name: '', proxy: 'direct' },
    { id: 'beta', name: '　 ' },
    { id: 'gamma' },
    { id: 'delta', name: '  自定义供应商  ' },
  ] }));

  const providers = await providerList(file, 'http://127.0.0.1:35472');

  expect(providers.map(({ id, name, mode }) => [id, name, mode])).toEqual([
    ['alpha', 'alpha', 'direct'],
    ['beta', 'beta', 'existing'],
    ['gamma', 'gamma', 'existing'],
    ['delta', '自定义供应商', 'existing'],
  ]);
});
