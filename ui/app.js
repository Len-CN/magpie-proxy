const link = document.getElementById('link');
const importButton = document.getElementById('import-button');
const subscriptionFile = document.getElementById('subscription-file');
const importFileButton = document.getElementById('import-file');
const nodes = document.getElementById('nodes');
const providers = document.getElementById('providers');
const status = document.getElementById('status');
const reload = document.getElementById('reload');
const token = document.querySelector('meta[name="proxy-session"]').content;
let state;
let busy = false;

function report(message, error = false) {
  status.textContent = message;
  status.toggleAttribute('data-error', error);
}

function render() {
  if (!state) return;
  nodes.replaceChildren(...(state.nodes.length ? state.nodes.map(name => new Option(name, name)) : [new Option('未导入订阅', '')]));
  if (state.nodes.length) nodes.value = state.selected;
  nodes.disabled = !state.ready;
  const oldFocus = document.activeElement?.id;
  const rows = state.providers.map((provider, index) => {
    const row = document.createElement('div');
    row.className = 'setting provider';
    const label = document.createElement('label');
    label.textContent = provider.name;
    if (provider.overrides) {
      const note = document.createElement('small');
      note.textContent = '账号或 API Key 的设置优先';
      label.append(note);
    }
    const select = document.createElement('select');
    select.id = `provider-${index}`;
    select.setAttribute('aria-label', `${provider.name}的出站方式`);
    label.htmlFor = select.id;
    if (provider.mode === 'existing') {
      const unchanged = new Option('沿用原设置', 'existing');
      unchanged.disabled = true;
      select.add(unchanged);
    }
    select.add(new Option('关闭 · 直连', 'direct'));
    const proxy = new Option('开启 · 代理', 'proxy');
    proxy.disabled = !state.ready;
    select.add(proxy);
    select.value = provider.mode;
    select.addEventListener('change', () => void update({ action: 'provider', id: provider.id, mode: select.value }, select.id));
    row.append(label, select);
    return row;
  });
  providers.replaceChildren(...rows);
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = '请先在 Magpie 的供应商页面保存供应商。';
    providers.append(empty);
  }
  providers.hidden = false;
  if (oldFocus?.startsWith('provider-')) document.getElementById(oldFocus)?.focus({ preventScroll: true });
}

async function call(payload) {
  const response = await fetch('api', {
    method: payload ? 'POST' : 'GET',
    headers: { 'X-Proxy-Session': token, 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(35000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '代理服务未响应。');
  return result;
}

async function callFile(text) {
  const response = await fetch('api', {
    method: 'POST',
    headers: { 'X-Proxy-Session': token, 'Content-Type': 'application/yaml' },
    body: text,
    signal: AbortSignal.timeout(35000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '无法导入订阅文件。');
  return result;
}

async function importFile() {
  const file = subscriptionFile.files?.[0];
  if (busy) return;
  if (!file) {
    report('请选择 Clash/Mihomo YAML 文件。', true);
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    report('订阅文件不能超过 2 MiB。', true);
    return;
  }
  busy = true;
  const controls = [...document.querySelectorAll('button, select, input')];
  const disabled = controls.map(control => control.disabled);
  controls.forEach(control => { control.disabled = true; });
  report('正在读取订阅文件并启动 Mihomo…');
  try {
    state = await callFile(await file.text());
    subscriptionFile.value = '';
    reload.hidden = true;
    report(state.issue || '', Boolean(state.issue));
  } catch (error) {
    report(error instanceof Error ? error.message : '无法导入订阅文件。', true);
    reload.hidden = false;
  } finally {
    busy = false;
    controls.forEach((control, index) => { control.disabled = disabled[index]; });
    render();
    importFileButton.focus({ preventScroll: true });
  }
}

async function update(payload, focusId) {
  if (busy) return;
  busy = true;
  const controls = [...document.querySelectorAll('button, select, input')];
  const disabled = controls.map(control => control.disabled);
  for (const control of controls) control.disabled = true;
  report(payload?.action === 'import' ? '正在下载订阅并启动 Mihomo…' : payload ? '正在应用设置…' : '正在读取代理设置…');
  try {
    state = await call(payload);
    if (payload?.action === 'import') link.value = '';
    reload.hidden = true;
    report(state.issue || '', Boolean(state.issue));
  } catch (error) {
    report(error instanceof Error ? error.message : '无法连接代理服务。', true);
    reload.hidden = false;
  } finally {
    busy = false;
    controls.forEach((control, index) => { control.disabled = disabled[index]; });
    render();
    if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
  }
}

// Magpie 的 iframe 沙箱允许脚本，但不允许表单提交。
importButton.addEventListener('click', () => {
  if (busy || !link.value.trim()) {
    if (!busy) report('请填写 HTTPS 订阅链接。', true);
    return;
  }
  void update({ action: 'import', link: link.value }, importButton.id);
});
importFileButton.addEventListener('click', () => void importFile());
link.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  importButton.click();
});
nodes.addEventListener('change', () => void update({ action: 'select', node: nodes.value }, nodes.id));
reload.addEventListener('click', () => void update());
void update();
