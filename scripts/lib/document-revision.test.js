import { afterEach, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateAtRevision } from './document-revision.js';

const id = 'a495bf48-bee1-4d64-9a30-83111644bcb4';
const roots = [];
const servers = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function cliFixture(serverVersion = '1.13.0', verifiedVersion) {
  const dir = mkdtempSync(join(tmpdir(), 'outline-revision-cli-'));
  roots.push(dir);
  const scripts = join(dir, 'scripts');
  mkdirSync(join(scripts, 'lib'), { recursive: true });
  for (const name of ['read.js', 'update.js', 'lib/document-revision.js', 'lib/outline-api.js', 'lib/temp-source.js'])
    cpSync(new URL('../' + name, import.meta.url), join(scripts, name));
  const file = join(dir, 'notes.txt');
  writeFileSync(file, 'fixture');
  const doc = { id, title: 'Review', text: 'first paragraph; aaa', revision: 3 };
  const calls = [];
  const fixture = { doc, calls, file, versionChecks: 0 };
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const endpoint = new URL(req.url).pathname.split('/').pop();
      if (endpoint === 'installation.info') {
        fixture.versionChecks++;
        return serverVersion ? Response.json({ data: { version: serverVersion } })
          : new Response(null, { status: 403 });
      }
      if (endpoint === 'upload') return fixture.failUpload
        ? new Response('private signed URL and response', { status: 403 })
        : new Response(null, {status:204});
      const body = await req.json();
      calls.push({ endpoint, body });
      if (endpoint === 'documents.info') return Response.json({ data: doc });
      if (endpoint === 'attachments.create') {
        fixture.onUpload?.();
        return Response.json({ data: { attachment: { id: 'fixture-file', name: body.name },
          ...(fixture.reservation ?? { uploadUrl: server.url + 'upload?access=private-secret' }) } });
      }
      if (endpoint === 'documents.update') {
        if (body.lastRevision !== doc.revision) return Response.json({ error: 'private fixture auth' }, { status: 404 });
        if (body.title) doc.title = body.title;
        if (body.text !== undefined) {
          if (body.editMode === 'patch') doc.text = doc.text.replace(body.findText, () => body.text);
          else if (body.editMode === 'replace') doc.text = body.text;
          else if (body.editMode === 'append') doc.text += body.text;
          else if (body.editMode === 'prepend') doc.text = body.text + doc.text;
        }
        doc.revision++;
        return Response.json({ data: doc });
      }
      return new Response(null, { status: 404 });
    }
  });
  servers.push(server);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ baseUrl: server.url.origin + '/api', apiToken: 'test-secret-token', verifiedVersion }));
  fixture.run = async (script, args) => {
    const proc = Bun.spawn([process.execPath, '--no-env-file', join(scripts, script), '--id', id, ...args], {
      env: { PATH: process.env.PATH }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'
    });
    proc.stdin.end();
    const [exit, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { exit, out, err };
  };
  return fixture;
}

test('read shows the revision and all write modes pass a guard; empty non-TTY stdin preserves a title-only edit', async () => {
  const f = cliFixture();
  const read = await f.run('read.js', ['--no-breadcrumb']);
  expect(read.out).toContain('Revision: 3');
  const output = f.file + '.md';
  const fileRead = await f.run('read.js', ['--no-breadcrumb', '--output-file', output]);
  expect(fileRead.out).toContain('Revision: 3');
  expect(readFileSync(output, 'utf8')).toBe(f.doc.text);
  for (const args of [
    ['--title', 'Renamed', '--last-revision', '3'],
    ['--find', 'first', '--text', 'next'],
    ['--mode', 'append', '--text', ' appended'],
    ['--mode', 'prepend', '--text', 'prefix '],
    ['--mode', 'replace', '--text', 'body'],
    ['--mode', 'patch', '--find', 'body', '--text', ''],
  ]) {
    const before = f.doc.revision;
    const start = f.calls.length;
    expect((await f.run('update.js', args)).exit).toBe(0);
    const calls = f.calls.slice(start);
    expect(calls.map(c => c.endpoint)).toEqual(['documents.info', 'documents.update']);
    expect(calls[1].body.lastRevision).toBe(before);
  }
  expect(f.calls.find(c => c.endpoint === 'documents.update').body).not.toHaveProperty('text');
  expect(f.doc.text).toBe('');
});

test('stale snapshots and overlapping patch matches have no mutation or temporary-file cleanup', async () => {
  const f = cliFixture();
  expect((await f.run('update.js', ['--last-revision', '2', '--attach', f.file])).err).toContain('Revision conflict');
  expect((await f.run('update.js', ['--find', 'aa', '--text', 'b'])).err).toContain('2 matches');
  expect((await f.run('update.js', ['--title', 'New', '--last-revision', '-1'])).exit).toBe(1);
  expect(f.calls.map(c => c.endpoint)).toEqual(['documents.info', 'documents.info']);
  expect(existsSync(f.file)).toBe(true);
});

test('a known older instance rejects explicit guards before reading or writing and warns on legacy calls', async () => {
  const f = cliFixture('1.9.2', '1.13.0');
  const denied = await f.run('update.js', ['--title', 'test', '--last-revision=3']);
  expect(denied.exit).toBe(1);
  expect(denied.err).toContain('verifiedVersion');
  expect(f.versionChecks).toBe(1);
  expect(f.calls).toHaveLength(0);
  const old = await f.run('update.js', ['--title','test']);
  expect(old.exit).toBe(0);
  expect(old.err).toContain('revision protection is unverified');
  expect(f.calls[1].body.lastRevision).toBe(3);
});

test('a scoped token uses its verified server version when installation.info is unavailable', async () => {
  for (const [fallback, allowed] of [[undefined, false], ['1.13.0', true]]) {
    const f = cliFixture(null, fallback);
    const edited = await f.run('update.js', ['--title', 'test', '--last-revision=3']);
    expect(edited.exit).toBe(allowed ? 0 : 1);
    expect(f.versionChecks).toBe(1);
    expect(f.calls.length).toBe(allowed ? 2 : 0);
  }
});

test('option typos cannot silently omit a revision and option-like text can be written literally', async () => {
  const f = cliFixture();
  for (const args of [
    ['--last-revison=3'], ['--last-revision=3', '--last-revision', '4'], ['--unknown'],
  ]) {
    expect((await f.run('update.js', ['--title', 'test', ...args])).exit).toBe(1);
  }
  expect(f.calls).toHaveLength(0);
  expect((await f.run('update.js', ['--last-revision=2', '--text=--literal', '--mode=replace'])).err).toContain('Revision conflict');
  const before = f.calls.length;
  expect((await f.run('update.js', ['-imissing', '--last-revision=3', '--title=test'])).err).toContain('Unknown Outline instance');
  expect(f.calls).toHaveLength(before);
  expect((await f.run('update.js', ['-i', 'default', '--last-revision=3', '--text=--literal', '--mode=replace'])).exit).toBe(0);
  expect(f.doc.text).toBe('--literal');
});

test('attachment writes retain their own prior revision and report partial results if another editor intervenes', async () => {
  const f = cliFixture();
  f.onUpload = () => { f.doc.text += '\nmanual'; f.doc.revision++; };
  const failed = await f.run('update.js', ['--title', 'Saved', '--attach', f.file]);
  expect(failed.exit).toBe(1);
  expect(failed.err).toContain('edit confirmed at revision 4');
  expect(failed.err).toContain('Confirmed uploads: 1');
  expect(failed.err).toContain('Revision conflict: expected 4, current revision 5');
  expect(failed.err).not.toContain('private fixture auth');
  expect(f.doc.text).toEndWith('manual');
  expect(existsSync(f.file)).toBe(true);
  expect(f.calls.map(c => c.endpoint)).toEqual([
    'documents.info', 'documents.update', 'attachments.create', 'documents.update', 'documents.info'
  ]);
  expect(f.calls.filter(c=>c.endpoint==='documents.update').map(c=>c.body.lastRevision)).toEqual([3,4]);
  delete f.onUpload;
  const start = f.calls.length;
  const completed = await f.run('update.js', ['--attach', f.file, '--json', '--keep']);
  expect(completed.exit).toBe(0);
  expect(JSON.parse(completed.out).data.text).toContain('attachments.redirect?id=fixture-file');
  expect(f.calls.slice(start).map(c=>c.endpoint)).toEqual(['documents.info', 'attachments.create', 'documents.update']);
  expect(f.calls.at(-1).body.lastRevision).toBe(5);
});

test('upload failures report potential allocation without printing signed URLs or storage response bodies', async () => {
  const f = cliFixture();
  f.failUpload = true;
  const failed = await f.run('update.js', ['--attach', f.file]);
  expect(failed.exit).toBe(1);
  expect(failed.err).toContain('Attachment allocated: fixture-file');
  expect(failed.err).not.toContain('private');
  expect(failed.err).not.toContain('test-secret-token');
  expect(existsSync(f.file)).toBe(true);
});

test('signed PUT transfers the bytes with storage headers only and a missing destination or redirect cannot link the file', async () => {
  const f = cliFixture();
  const uploads = [];
  let redirect = false;
  const storage = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req) {
    uploads.push({path:new URL(req.url).pathname, method:req.method, headers:Object.fromEntries(req.headers), text:await req.text()});
    return redirect ? new Response(null, {status:307,headers:{location:'/redirected'}}) : new Response(null,{status:204});
  }});
  servers.push(storage);
  f.reservation = {mode:'put',url:storage.url+'object?signature=private-secret',headers:{
    'Content-Type':'text/plain','Content-Length':'7','Cache-Control':'max-age=123','Content-Disposition':'attachment'
  }};
  const attached = await f.run('update.js', ['--attach',f.file,'--keep']);
  expect(attached.exit).toBe(0);
  expect(uploads[0]).toMatchObject({method:'PUT',text:'fixture',path:'/object',headers:{
    'content-type':'text/plain','content-length':'7','cache-control':'max-age=123','content-disposition':'attachment'
  }});
  expect(uploads[0].headers.authorization).toBeUndefined();
  expect(attached.out).not.toContain('private-secret');
  redirect=true;
  const before = f.doc.revision;
  const refused = await f.run('update.js', ['--attach',f.file]);
  expect(refused.exit).toBe(1);
  expect(refused.err).not.toContain('private-secret');
  expect(uploads.map(x=>x.path)).toEqual(['/object','/object']);
  f.reservation={};
  expect((await f.run('update.js',['--attach',f.file])).exit).toBe(1);
  expect(f.doc.revision).toBe(before);
  expect(existsSync(f.file)).toBe(true);
});

test('404 or 409 alone never signals a changed revision; readback uses the same ID and no retries', async () => {
  for (const status of [404, 409, 403]) {
    for (const data of [{ id, revision: 8 }, { id, revision: 5 }, { id, revision: 7 }, { id: 'elsewhere', revision: 8 }, undefined]) {
      const methods = [];
      const request = async (endpoint, body) => {
        methods.push(endpoint);
        expect(body.id).toBe(id);
        if (endpoint === 'documents.update') throw Object.assign(new Error('secret contents'), { status });
        return { data };
      };
      const fail = updateAtRevision(request, id, 7, { text: 'demo' });
      await expect(fail).rejects.toThrow(status !== 403 && data?.id === id && data.revision !== 7 ? 'Revision conflict' : 'Update not confirmed');
      expect(methods).toEqual(status === 403 ? ['documents.update'] : ['documents.update', 'documents.info']);
    }
  }
});
