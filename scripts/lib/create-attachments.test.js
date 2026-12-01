import { expect, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const id = 'a0ca7a50-a8ef-4f4d-bccd-5afebc3ee2d0';
const attachmentId = 'c0c6cecb-1ff3-4f55-bddd-830ba01a59fd';

async function runCreate(mode, keep = false, standaloneArgs) {
  const calls = [];
  const doc = { id, title: 'Meeting', url: '/doc/meeting', revision: 3 };
  const root = mkdtempSync(join(tmpdir(), 'outline-create-'));
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const endpoint = new URL(request.url).pathname;
      if (endpoint === '/upload') {
        const file = request.method === 'PUT' ? await request.text() : await (await request.formData()).get('file').text();
        calls.push({ endpoint, file, method: request.method, auth: request.headers.get('authorization') });
        return Response.json({ storageResponse: 'private-storage-field' });
      }
      const body = await request.json();
      calls.push({ endpoint, body });
      if (endpoint === '/api/installation.info') return Response.json({ data: { version: mode === 'old' ? '1.9.2' : '1.13.0' } });
      if (endpoint === '/api/documents.create') {
        return Response.json({ data: { ...doc, revision: mode === 'no-revision' ? undefined : 3 } });
      }
      if (endpoint === '/api/attachments.create') {
        const attachment = { id: attachmentId, name: body.name, size: body.size };
        const target = mode === 'put' ? { mode: 'put', url: '/upload?key=private-signature', headers: { 'x-amz-meta-key': 'private-signature' } }
          : mode === 'unknown-transfer' ? {} : { uploadUrl: '/upload?key=private-signature', form: { policy: 'private-signature' } };
        return Response.json({ data: { attachment, ...target } });
      }
      if (endpoint === '/api/documents.update') {
        if (mode === 'conflict') return Response.json({ error: 'not_found' }, { status: 404 });
        if (mode === 'lost-ack') server.stop(true); // Drop the socket after receiving the write.
        return Response.json({ data: { ...doc, revision: 4 } });
      }
      if (endpoint === '/api/documents.info') return Response.json({ data: { ...doc, revision: 4, text: 'Manual edit' } });
      return Response.json({ error: 'unexpected request' }, { status: 500 });
    },
  });
  try {
    cpSync(new URL('../', import.meta.url), join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'config.json'), JSON.stringify({ baseUrl: server.url + 'api' }));
    const body = join(root, 'meeting.md');
    const attachment = join(root, 'note.txt');
    writeFileSync(body, 'Short minutes');
    writeFileSync(attachment, 'Tiny note');
    const args = standaloneArgs
      ? ['scripts/attachments.js', '--action', 'create', ...standaloneArgs(attachment)]
      : ['scripts/create.js', '--title', doc.title, '--file', body, '--attach', attachment];
    const child = Bun.spawn([process.execPath, '--no-env-file', ...args, '--json', ...(keep ? ['--keep'] : [])], {
      cwd: root, env: { OUTLINE_API_TOKEN: 'fixture-only' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exit, calls, stderr, output: stdout ? JSON.parse(stdout) : undefined, kept: [existsSync(body), existsSync(attachment)] };
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

test('create appends to the returned revision and returns the confirmed new document, respecting --keep', async () => {
  for (const keep of [false, true]) {
    const { exit, calls, kept, output } = await runCreate('ok', keep);
    expect(exit).toBe(0);
    expect(calls.map(c => c.endpoint)).toEqual(['/api/installation.info', '/api/documents.create', '/api/attachments.create', '/upload', '/api/documents.update']);
    expect(calls[3].file).toBe('Tiny note');
    expect(calls[4].body).toMatchObject({ id, lastRevision: 3, editMode: 'append', text: expect.stringContaining(attachmentId) });
    expect(output.data).toMatchObject({ id, revision: 4 });
    expect(kept).toEqual([keep, keep]);
  }
});

test('an unconfirmed append reports the created page and uploaded links, keeps inputs and never replays the write', async () => {
  for (const mode of ['conflict', 'lost-ack', 'no-revision']) {
    const { exit, calls, kept, output } = await runCreate(mode);
    expect(exit).toBe(1);
    expect(output).toMatchObject({ status: 'partial', documentId: id, recovery: expect.stringContaining('do not run create again') });
    expect(kept).toEqual([true, true]);
    expect(calls.filter(c => c.endpoint === '/api/documents.create')).toHaveLength(1);
    if (mode === 'no-revision') {
      expect(calls.map(c => c.endpoint)).toEqual(['/api/installation.info', '/api/documents.create']);
      expect(output.uploadedLinks).toEqual([]);
    } else {
      expect(calls.filter(c => c.endpoint === '/api/documents.update').map(c => c.body.lastRevision)).toEqual([3]);
      expect(output.uploadedLinks).toEqual([expect.stringContaining(attachmentId)]);
    }
  }
});

test('create with attachments warns when the installation cannot enforce the revision', async () => {
  const { exit, stderr } = await runCreate('old');
  expect(exit).toBe(0);
  expect(stderr).toContain('revision protection is unverified');
  expect((await runCreate('ok')).stderr).not.toContain('unverified');
});

test('standalone upload confirms both storage methods and omits signed storage data', async () => {
  for (const [mode, method] of [['ok', 'POST'], ['put', 'PUT']]) {
    const keep = mode === 'put';
    const { exit, calls, kept, output } = await runCreate(mode, keep, file =>
      ['--file', file, '--size', '9', '--document-id', id]);
    expect(exit).toBe(0);
    expect(calls.map(c => c.endpoint)).toEqual(['/api/attachments.create', '/upload']);
    expect(calls[1]).toMatchObject({ method, file: 'Tiny note', auth: method === 'POST' ? 'Bearer fixture-only' : null });
    expect(output).toMatchObject({ data: { attachment: { id: attachmentId } }, uploadStatus: { ok: true, status: 200 },
      redirectPath: '/api/attachments.redirect?id=' + attachmentId, markdown: expect.stringContaining(attachmentId) });
    expect(JSON.stringify(output)).not.toContain('private-');
    expect(kept[1]).toBe(keep);
  }
});

test('standalone distinguishes metadata only, a mismatched size and unconfirmed transfer', async () => {
  const reserved = await runCreate('put', false, () => ['--name', 'note.txt', '--size', '9']);
  expect(reserved.exit).toBe(0);
  expect(reserved.calls.map(c => c.endpoint)).toEqual(['/api/attachments.create']);
  expect(reserved.output).toMatchObject({ data: { attachment: { id: attachmentId } }, uploadStatus: null, markdown: null, cleaned: [] });
  expect(JSON.stringify(reserved.output)).not.toContain('private-');
  const mismatch = await runCreate('ok', false, file => ['--file', file, '--size', '99']);
  expect(mismatch.exit).toBe(1);
  expect(mismatch.calls).toBeEmpty();
  expect(mismatch.kept[1]).toBe(true);
  const unknown = await runCreate('unknown-transfer', false, file => ['--file', file]);
  expect(unknown.exit).toBe(1);
  expect(unknown.output).toMatchObject({ data: { attachment: { id: attachmentId } }, uploadStatus: { state: 'unconfirmed' }, cleaned: [] });
  expect(unknown.kept[1]).toBe(true);
});
