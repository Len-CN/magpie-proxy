const link = document.getElementById('link');
const importButton = document.getElementById('import-button');
const subscriptionFile = document.getElementById('subscription-file');
const importFileButton = document.getElementById('import-file');
const pickFile = document.getElementById('pick-file');
function syncFile() {
  const name = subscriptionFile.files?.[0]?.name;
  document.getElementById('file-name').textContent = name || '选择 YAML 文件';
  pickFile.title = name || '';
  pickFile.setAttribute('aria-label', name ? `更换文件：${name}` : '选择订阅 YAML 文件');
  importFileButton.disabled = !name;
}
pickFile.addEventListener('click', () => subscriptionFile.click());
subscriptionFile.addEventListener('change', syncFile);
const nodes = document.getElementById('nodes');
const probeAll = document.getElementById('probe-all');
const delays = new Map();
let stopProbes = false;
const providers = document.getElementById('providers');
const status = document.getElementById('status');
const reload = document.getElementById('reload');
const token = document.querySelector('meta[name="proxy-session"]').content;
const master = document.getElementById('master');
const routeState = document.getElementById('route-state');
const routeDetail = document.getElementById('route-detail');
let state;
let busy = false;

function paint(tokens) {
  if (!tokens || typeof tokens !== 'object') return;
  const root = document.documentElement;
  for (const key of ['bg', 'fg', 'card', 'muted', 'line', 'accent', 'accent-soft', 'accent-fg', 'red', 'green', 'faint']) {
    const value = tokens[key];
    if (typeof value === 'string' && CSS.supports('color', value)) root.style.setProperty(`--magpie-${key}`, value);
  }
  if (typeof tokens.font === 'string' && CSS.supports('font-family', tokens.font)) root.style.setProperty('--magpie-font', tokens.font);
}
try { paint(JSON.parse(new URLSearchParams(location.hash.slice(1)).get('theme'))); } catch { /* 直接打开本地页时使用默认主题。 */ }
addEventListener('message', e => {
  if (parent === window || e.source !== parent || e.data?.magpie !== 1 || e.data.event !== 'theme') return;
  document.documentElement.dataset.theme = e.data.data.dark ? 'dark' : 'light';
  paint(e.data.data.tokens);
});

function report(message, error = false) {
  status.textContent = message;
  status.toggleAttribute('data-error', error);
}

function renderNodes() {
  const names = state?.nodes || [];
  document.getElementById('selected-node').textContent = state?.selected || (state ? '未导入订阅' : '状态未知');
  document.getElementById('node-count').textContent = `${names.length} 个节点`;
  probeAll.disabled = !state?.ready || !names.length;
  nodes.replaceChildren(...names.map((name, index) => {
    const row = document.createElement('div');
    row.className = 'node-row';
    const choice = document.createElement('button');
    choice.className = 'node-choice';
    choice.id = `node-${index}`;
    choice.textContent = name;
    choice.disabled = !state.ready;
    choice.setAttribute('aria-pressed', String(name === state.selected));
    choice.addEventListener('click', () => { if (name !== state.selected) void update({ action: 'select', node: name }, choice.id); });
    const result = document.createElement('small');
    result.className = 'node-delay';
    result.id = `delay-${index}`;
    result.textContent = delays.get(name) || '';
    const test = document.createElement('button');
    test.textContent = '测延迟';
    test.disabled = !state.ready;
    test.setAttribute('aria-label', `测延迟：${name}`);
    test.setAttribute('aria-describedby', result.id);
    test.addEventListener('click', () => void measure(index, test));
    row.append(choice, result, test);
    return row;
  }));
}

function render() {
  master.disabled = !state?.ready;
  master.setAttribute('aria-pressed', String(Boolean(state?.ready && state.enabled)));
  master.textContent = state?.ready ? (state.enabled ? '关闭代理' : '开启代理') : '代理总开关';
  const mode = !state ? 'unknown' : state.issue ? 'error' : !state.ready ? 'empty' : state.enabled ? 'proxy' : 'direct';
  routeState.dataset.mode = mode;
  routeState.textContent = { unknown: '状态未知', error: '内核异常', empty: '等待导入节点', proxy: '代理已开启', direct: '总开关已关闭 · 直连' }[mode];
  routeDetail.textContent = state?.ready ? [state.enabled ? '出口：' + state.selected : '待恢复：' + state.selected, '已配置 ' + state.providers.filter(p => p.mode === 'proxy').length + ' 个代理供应商'].join(' · ') : '';
  renderNodes();
  if (!state) {
    providers.hidden = true;
    return;
  }
  const oldFocus = document.activeElement?.id;
  const rows = state.providers.map((provider, index) => {
    const row = document.createElement('div');
    row.className = 'setting provider';
    const label = document.createElement('label');
    label.textContent = provider.name;
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.className = 'switch';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', `${provider.name}使用插件代理`);
    toggle.id = `provider-${index}`;
    label.htmlFor = toggle.id;
    toggle.checked = provider.mode === 'proxy';
    toggle.disabled = !state.ready && !toggle.checked;
    toggle.addEventListener('change', () => void update({ action: 'provider', id: provider.id, mode: toggle.checked ? 'proxy' : 'direct' }, toggle.id));
    row.append(label, toggle);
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
    delays.clear();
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
    syncFile();
    (importFileButton.disabled ? pickFile : importFileButton).focus({ preventScroll: true });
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
    if (payload?.action === 'import') { link.value = ''; delays.clear(); }
    reload.hidden = true;
    report(state.issue || '', Boolean(state.issue));
  } catch (error) {
    state = undefined;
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
async function measure(index, trigger) {
  if (busy || !state?.ready) return;
  busy = true;
  stopProbes = false;
  const all = index === undefined;
  const queue = all ? [...state.nodes.keys()] : [index];
  const total = queue.length;
  let completed = 0;
  const controls = [...document.querySelectorAll('button, select, input')];
  const previous = controls.map(el => el.disabled);
  controls.forEach(el => { el.disabled = true; });
  if (all) { probeAll.textContent = '停止'; probeAll.disabled = false; }
  report(`正在测延迟… 0/${total}`);
  async function worker() {
    while (!stopProbes && queue.length) {
      const next = queue.shift();
      const name = state.nodes[next];
      const output = document.getElementById(`delay-${next}`);
      output.textContent = '测试中…';
      let result;
      try {
        const data = await call({ action: 'delay', node: name });
        result = data.delay === null ? '不可达' : `${data.delay} ms`;
      } catch (error) { result = error instanceof Error ? error.message : '测试失败'; }
      delays.set(name, result);
      output.textContent = result;
      completed++;
      report(all ? `已测 ${completed}/${total}` : `${name} · ${result}`);
    }
  }
  try { await Promise.all(Array.from({ length: Math.min(4, total) }, worker)); }
  finally {
    busy = false;
    if (stopProbes) report(`已停止，已测 ${completed}/${total}`);
    probeAll.textContent = '测全部';
    controls.forEach((el, i) => { el.disabled = previous[i]; });
    trigger.focus({ preventScroll: true });
  }
}
probeAll.addEventListener('click', () => {
  if (busy) { stopProbes = true; probeAll.disabled = true; }
  else void measure(undefined, probeAll);
});
reload.addEventListener('click', () => void update());
master.addEventListener('click', () => { if (state?.ready) void update({ action: 'master', enabled: !state.enabled }, master.id); });
document.getElementById('refresh').addEventListener('click', () => void update(undefined, 'refresh'));
void update();
