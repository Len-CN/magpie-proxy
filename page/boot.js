const retry = document.getElementById('retry');
const status = document.getElementById('status');

function unavailable() {
  status.textContent = '未连接到代理服务。';
  retry.hidden = false;
}

retry.addEventListener('click', () => location.reload());
setTimeout(unavailable, 6000);

(async () => {
  const theme = await window.magpie.ready;
  const options = await window.magpie.options.get();
  const configured = Number(options.port);
  const port = Number.isInteger(configured) && configured > 0 && configured < 65536 ? configured : 35471;
  const target = new URL(window.magpie.service || `http://127.0.0.1:${port}/`);
  target.searchParams.set('theme', theme.dark ? 'dark' : 'light');
  target.hash = new URLSearchParams({ theme: JSON.stringify(theme.tokens || {}) }).toString();
  location.replace(target.href);
})().catch(unavailable);
