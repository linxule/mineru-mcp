import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { temporaryPrefix } from './temp-dir.mjs';
import { join } from 'node:path';
const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

// Exercise the built entry points against a local MinerU API double. No real
// credential, document upload, or provider request is needed for these tests.
async function mockApi(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ url: req.url, method: req.method, body, auth: req.headers.authorization });
    let data;
    if (req.url === '/extract/task') data = { task_id: 'task-1' };
    else if (req.url === '/extract/task/batch') data = { batch_id: 'batch-1' };
    else if (req.url === '/extract/task/task-1') data = { task_id: 'task-1', state: 'running', extract_progress: { extracted_pages: 2, total_pages: 5 } };
    else if (req.url === '/extract-results/batch/batch-1') data = { batch_id: 'batch-1', extract_result: Array.from({ length: 12 }, (_, i) => ({ file_name: `paper-${i}.pdf`, state: 'pending' })) };
    else if (req.url === '/extract-results/batch/batch-long') data = { batch_id: 'batch-long', extract_result: [
      { file_name: 'book.pdf', data_id: 'book__p00201-00400', state: 'running', extract_progress: { extracted_pages: 3, total_pages: 200 } },
      { file_name: 'book.pdf', data_id: 'book__p00001-00200', state: 'done', full_zip_url: 'https://cdn.example.test/1.zip' },
      { file_name: 'book.pdf', data_id: 'book__p00401-00450', state: 'failed', err_msg: 'number of pages exceeds limit' },
    ] };
    else if (req.url === '/extract/task/expired') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'A0211', msg: 'expired' }));
      return;
    } else {
      res.writeHead(404); res.end(); return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ code: 0, data }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

async function verifyTools(client, requests) {
  assert.equal(client.getServerVersion().version, packageVersion);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['mineru_batch','mineru_batch_status','mineru_bundle','mineru_cancel','mineru_capabilities','mineru_download_results','mineru_merge_slices','mineru_operation_status','mineru_parse','mineru_parse_long','mineru_resume','mineru_status','mineru_submit','mineru_upload_batch']);
  assert.deepEqual(tools.find(tool => tool.name === 'mineru_parse').inputSchema.required, ['url']);
  const call = async (name, args) => {
    const result=await client.callTool({name,arguments:args});
    if(result.structuredContent){const value=result.structuredContent;assert.ok(['ok','partial','error'].includes(value.status));assert.ok(value.data);assert.ok(Array.isArray(value.errors));assert.ok(Array.isArray(value.warnings));assert.equal(value.meta.extra.contract,'mineru.execution.v1');}
    return result;
  };
  const parsed = await call('mineru_parse', { url: 'https://example.test/paper.pdf', ocr: false, formula: false, table: true, formats: ['html'] });
  assert.match(parsed.content[0].text, /Task created: task-1/);
  assert.deepEqual(requests.at(-1).body, { url: 'https://example.test/paper.pdf', model_version: 'pipeline', is_ocr: false, enable_formula: false, enable_table: true, extra_formats: ['html'] });
  assert.equal(requests.at(-1).auth, 'Bearer test-only');
  const status = await call('mineru_status', { task_id: 'task-1' });
  assert.equal(status.content[0].text, 'running | task-1 | 2/5 pages');
  const detailed = await call('mineru_status', { task_id: 'task-1', format: 'detailed' });
  assert.equal(JSON.parse(detailed.content[0].text).state, 'running');
  for (const urls of [['https://example.test/a.pdf'], 'https://example.test/a.pdf', '["https://example.test/a.pdf"]']) {
    const batch = await call('mineru_batch', { urls, model: 'vlm' });
    assert.match(batch.content[0].text, /1 files queued/);
    assert.deepEqual(requests.at(-1).body, { files: [{ url: 'https://example.test/a.pdf' }], model_version: 'vlm' });
  }
  const batch = await call('mineru_batch_status', { batch_id: 'batch-1' });
  assert.match(batch.content[0].text, /paper-9.pdf/);
  assert.doesNotMatch(batch.content[0].text, /paper-10.pdf/);
  assert.match(batch.content[0].text, /\[\+2 more, use offset=10\]/);
  const page = await call('mineru_batch_status', { batch_id: 'batch-1', offset: 10, limit: 1 });
  assert.match(page.content[0].text, /paper-10.pdf/);
  assert.doesNotMatch(page.content[0].text, /paper-11.pdf/);
  const beforeInvalid = requests.length;
  assert.equal((await call('mineru_parse', {})).isError, true);
  assert.equal((await call('mineru_batch', { urls: ['a'], model: 'invalid' })).isError, true);
  assert.equal(requests.length, beforeInvalid);
  // Long documents: one batch of <=200-page page_ranges slices, data_id encodes the range
  const long = await call('mineru_parse_long', { url: 'https://example.test/book.pdf', total_pages: 450, ocr: true });
  assert.match(long.content[0].text, /"book" \(450 pages\) queued as 3 slice/);
  assert.deepEqual(requests.at(-1).body, { model_version: 'pipeline', files: [
    { data_id: 'book__p00001-00200', page_ranges: '1-200', is_ocr: true, url: 'https://example.test/book.pdf' },
    { data_id: 'book__p00201-00400', page_ranges: '201-400', is_ocr: true, url: 'https://example.test/book.pdf' },
    { data_id: 'book__p00401-00450', page_ranges: '401-450', is_ocr: true, url: 'https://example.test/book.pdf' },
  ] });
  const small = await call('mineru_parse_long', { url: 'https://example.test/short.pdf', total_pages: 7, slice_size: 3, name: 'my report' });
  assert.deepEqual(requests.at(-1).body.files.map(f => [f.data_id, f.page_ranges]), [['my_report__p00001-00003', '1-3'], ['my_report__p00004-00006', '4-6'], ['my_report__p00007-00007', '7-7']]);
  assert.equal((await call('mineru_parse_long', { url: 'https://example.test/x.pdf' })).isError, true); // total_pages required for URLs
  assert.equal((await call('mineru_parse_long', { url: 'https://example.test/x.pdf', file: '/tmp/x.pdf', total_pages: 5 })).isError, true);
  // Merge reports per-slice state, ordered by page range, without touching the filesystem
  const merge = await call('mineru_merge_slices', { batch_id: 'batch-long', output_dir: '/nonexistent/never-written' });
  assert.equal(merge.isError, undefined);
  assert.match(merge.content[0].text, /1\/3 slices done/);
  assert.match(merge.content[0].text, /Still processing: 201-400/);
  assert.match(merge.content[0].text, /Failed: 401-450 \(number of pages exceeds limit\)/);
  const notSliced = await call('mineru_merge_slices', { batch_id: 'batch-1', output_dir: '/nonexistent' });
  assert.equal(notSliced.isError, true);
  const expired = await call('mineru_status', { task_id: 'expired' });
  assert.equal(expired.isError, true);
  assert.match(expired.content[0].text, /Token expired/);
}

test('stdio preserves tools, request mapping, defaults and errors with Zod 4', { timeout: 30000 }, async t => {
  const api = await mockApi(t);
  const client = new Client({ name: 'mineru-regression', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: ['dist/index.js'], env: { PATH: process.env.PATH, MINERU_API_KEY: 'test-only', MINERU_BASE_URL: api.baseUrl }, stderr: 'pipe' });
  t.after(() => client.close());
  await client.connect(transport);
  await verifyTools(client, api.requests);
});

// npm links the bin under its command name on POSIX. Invoking dist/index.js
// directly misses an entry-point guard that checks only the filename.
test('stdio starts through an npm-style mineru-mcp bin link', {
  timeout: 15000, skip: process.platform === 'win32',
}, async t => {
  const dir = mkdtempSync(temporaryPrefix('mineru-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'mineru-mcp');
  symlinkSync(new URL('../dist/index.js', import.meta.url), bin);
  const client = new Client({ name: 'mineru-bin', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [bin], stderr: 'pipe',
  }));
  assert.equal(client.getServerVersion().version, packageVersion);
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'mineru_capabilities'));
});

test('HTTP preserves session lifecycle, malformed request handling and tool behavior with Express 5', { timeout: 30000 }, async t => {
  const api = await mockApi(t);
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const child = spawn(process.execPath, ['dist/server.js'], { env: { PATH: process.env.PATH, MINERU_API_KEY: 'test-only', MINERU_BASE_URL: api.baseUrl, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  t.after(async () => { if (child.exitCode === null) { const exit = once(child, 'exit'); child.kill(); await exit; } });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null, logs);
    try { if ((await fetch(`${base}/health`)).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: 'ok', service: 'mineru-mcp' });
  for (const method of ['GET', 'DELETE']) assert.equal((await fetch(`${base}/mcp`, { method })).status, 400);
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status, 400);
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status, 400);
  const client = new Client({ name: 'mineru-http-regression', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  t.after(() => client.close());
  await client.connect(transport);
  assert.ok(transport.sessionId);
  const sessionId = transport.sessionId;
  await verifyTools(client, api.requests);
  await transport.terminateSession();
  assert.equal((await fetch(`${base}/mcp`, { headers: { 'mcp-session-id': sessionId } })).status, 400);
});
