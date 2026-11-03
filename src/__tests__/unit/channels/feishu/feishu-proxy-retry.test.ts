import '../../../setup/test-setup.js';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import { _testOnly } from '../../../../channels/feishu/adapter.js';

it('retries rejected CONNECT without sending a POST twice through a real proxy', async (t) => {
  let originRequests = 0;
  let tunnels = 0;
  const sockets = new Set<Socket>();
  const origin = createServer((req, res) => {
    originRequests += 1;
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      assert.equal(body, JSON.stringify({ name: 'test-chat' }));
      assert.equal(req.url, '/chats?uuid=stable');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 0 }));
    });
  });
  const proxy = createServer();
  for (const server of [origin, proxy]) {
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
  }
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    proxy.close();
    origin.close();
  });
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
  const originPort = (origin.address() as { port: number }).port;
  proxy.on('connect', (_req, client, head) => {
    tunnels += 1;
    if (tunnels === 1) {
      client.end('HTTP/1.1 530 Origin DNS Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = connect(originPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    sockets.add(upstream);
    upstream.on('close', () => sockets.delete(upstream));
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = (proxy.address() as { port: number }).port;
  const http = _testOnly.buildHttpInstanceWithEnvProxy('feishu', {
    HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
  });
  const result = await http.post(`http://127.0.0.1:${originPort}/chats`, { name: 'test-chat' }, {
    params: { uuid: 'stable' },
  });
  assert.equal(result.code, 0);
  assert.equal(tunnels, 2);
  assert.equal(originRequests, 1);
});

for (const status of [200, 403, undefined]) {
  it(`does not retry an API error after CONNECT ${status}`, async () => {
    let calls = 0;
    const failure = new Error('HTTP 530');
    const http = _testOnly.buildHttpInstanceWithEnvProxy('feishu', {
      HTTPS_PROXY: 'http://proxy.example.test:8118',
    }, {
      request: async (options: any) => {
        calls += 1;
        if (status !== undefined) options.httpsAgent.emit('proxyConnect', { statusCode: status });
        throw failure;
      },
    } as any);
    await assert.rejects(http.request({ url: 'https://open.feishu.cn/chats', method: 'POST' }),
      (error) => error === failure);
    assert.equal(calls, 1);
  });
}

it('bounds CONNECT retries and preserves the last error and original request', async () => {
  let calls = 0;
  const failure = new Error('proxy DNS failed');
  const data = { name: 'test-chat' };
  const params = { uuid: 'stable' };
  const http = _testOnly.buildHttpInstanceWithEnvProxy('feishu', {
    HTTPS_PROXY: 'http://proxy.example.test:8118',
  }, {
    request: async (options: any) => {
      calls += 1;
      assert.equal(options.data, data);
      assert.equal(options.params, params);
      options.httpsAgent.emit('proxyConnect', { statusCode: 530 });
      throw failure;
    },
  } as any);
  await assert.rejects(http.request({ url: 'https://open.feishu.cn/chats', method: 'POST', data, params }),
    (error) => error === failure);
  assert.equal(calls, 5);
});

it('does not replay an upload stream after CONNECT 530', async () => {
  let calls = 0;
  const failure = new Error('proxy DNS failed');
  const http = _testOnly.buildHttpInstanceWithEnvProxy('feishu', {
    HTTPS_PROXY: 'http://proxy.example.test:8118',
  }, {
    post: async (_url: string, _data: unknown, options: any) => {
      calls += 1;
      options.httpsAgent.emit('proxyConnect', { statusCode: 530 });
      throw failure;
    },
  } as any);
  await assert.rejects(http.post('https://open.feishu.cn/upload', Readable.from(['file'])),
    (error) => error === failure);
  assert.equal(calls, 1);
});
