import { expect, test } from 'bun:test';
import { parseNodes } from '../src/subscription';

test('跳过订阅信息和无效端口，保留真实节点的顺序与协议字段', () => {
  const yaml = `
allow-lan: true
proxies:
  - {name: 剩余流量, type: http, server: subscription-info.invalid, port: 1}
  - {name: 套餐到期, type: http, server: SUBSCRIPTION-INFO.INVALID., port: 1}
  - {name: 端口错误, type: http, server: proxy.example.test, port: 65536}
  - {name: HTTPS 出口, type: http, server: proxy.example.test, port: 443, tls: true}
  - name: IPv6 出口
    type: vless
    server: '2001:db8::1'
    port: 8443
    network: ws
    flow: null
    ws-opts: {path: /fixture}
`;

  const nodes = parseNodes(Bun.YAML.parse(yaml));

  expect(nodes.map(node => node.name)).toEqual(['HTTPS 出口', 'IPv6 出口']);
  expect(nodes[1]).toMatchObject({ server: '2001:db8::1', flow: null, 'ws-opts': { path: '/fixture' } });
});
