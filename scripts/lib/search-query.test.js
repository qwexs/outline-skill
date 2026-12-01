import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { buildSearchBody } from './search-query.js';

const id = 'ad7023bf-02f8-41dd-9633-fdf84f9d1b86';
test('keyword search keeps the original wire format and can target a subtree', () => {
  expect(buildSearchBody({ query: 'wiki', collection: id, within: id, 'date-filter': 'week' })).toEqual({
    query: 'wiki', limit: 25, collectionId: id, documentId: id, dateFilter: 'week',
  });
});
test('filter-only search combines the original author, subtree, collection and update period', () => {
  expect(buildSearchBody({ 'created-by': id, within: id, collection: id, 'date-filter': 'month' })).toEqual({
    limit: 25,
    filters: [
      { field: 'createdById', operator: 'eq', value: id },
      { field: 'collectionId', operator: 'eq', value: id },
      { field: 'documentId', operator: 'eq', value: id },
      { field: 'updatedAt', operator: 'gte', value: '-P1M' },
    ],
  });
});
test('incomplete filters and empty queries cannot turn into a global search', () => {
  for (const options of [{}, { within: '' }, { collection: 'invalid' }, { query: '  ' }, { 'date-filter': 'other' }, { query: 'wiki', limit: '2x' }]) {
    expect(() => buildSearchBody(options)).toThrow();
  }
});

test('the CLI checks capabilities on the chosen instance before running an author search', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'outline-search-'));
  let version = '1.13.0';
  let probeStatus = 200;
  const calls = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const endpoint = new URL(request.url).pathname;
      calls.push(endpoint);
      if (endpoint === '/api/installation.info') return Response.json({ data: { version } }, { status: probeStatus });
      if (endpoint !== '/api/documents.search') return new Response(null, { status: 404 });
      return Response.json({ data: [], body: await request.json() });
    },
  });
  async function search() {
    calls.length = 0;
    const cmd = Bun.spawn([process.execPath, 'scripts/search.js', '--created-by', id, '--instance=work', '--json'], {
      cwd: dir, env: { OUTLINE_API_TOKEN_WORK: 'fixture' }, stdout: 'pipe', stderr: 'pipe',
    });
    const [exit, out] = await Promise.all([cmd.exited, new Response(cmd.stdout).text()]);
    return { exit, out };
  }
  try {
    cpSync(new URL('../', import.meta.url), join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ instances: { work: { baseUrl: server.url.origin, verifiedVersion: version } } }));
    const supported = await search();
    expect(supported.exit).toBe(0);
    expect(JSON.parse(supported.out).body.filters).toEqual([{ field: 'createdById', operator: 'eq', value: id }]);
    version = '1.9.2';
    expect((await search()).exit).toBe(1);
    expect(calls).toEqual(['/api/installation.info']);
    probeStatus = 403;
    expect((await search()).exit).toBe(0);
    probeStatus = 503;
    expect((await search()).exit).toBe(1);
    expect(calls).toEqual(['/api/installation.info']);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
