const save = document.getElementById('save');
const status = document.getElementById('status');
const fields = Array.from(document.querySelectorAll('input'));
function lock(disabled) { fields.forEach(input => { input.disabled = disabled; }); save.disabled = disabled; }
lock(true);
(async () => {
  await window.magpie.ready;
  const options = await window.magpie.options.get();
  fields.forEach(input => { input.value = options[input.id] ?? ''; });
  lock(false);
})().catch(() => { status.textContent = '无法读取插件设置，请重新打开面板。'; });
save.addEventListener('click', async () => {
  const [port, binary, proxy] = fields;
  const n = port.valueAsNumber;
  if (!port.validity.valid || (port.value && (!Number.isInteger(n) || n === 35472 || n === 35473))) {
    status.textContent = '请选择有效端口，不能使用 35472 或 35473。'; port.focus(); return;
  }
  lock(true);
  try {
    const options = { ...await window.magpie.options.get() };
    for (const [key, value] of [['port', port.value ? n : ''], ['mihomo', binary.value.trim()], ['subscriptionProxy', proxy.value.trim()]]) {
      if (value === '') delete options[key]; else options[key] = value;
    }
    await window.magpie.options.set(options);
    status.textContent = '已保存。';
  } catch { status.textContent = '保存失败，请重试。'; }
  finally { lock(false); }
});
