#!/usr/bin/env node
import { makeRequest, uploadAttachment, getDocumentBreadcrumb, hasVerifiedOutlineVersion } from './lib/outline-api.js';
import { documentRevision, updateAtRevision } from './lib/document-revision.js';
import { printCleaned, unlinkTempSources } from './lib/temp-source.js';
import { readFileSync, existsSync } from 'fs';

const args = process.argv.slice(2);
const get = (flag) => {
  const i = args.indexOf(flag);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
};
const has = (flag) => args.includes(flag);

const getMulti = (flag) => {
  const result = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag) result.push(args[i + 1]);
  }
  return result;
};

const VALID_FLAGS = [
  '--help',
  '--instance', '-i',
  '--title', '--text', '--file',
  '--collection', '--parent',
  '--template-id', '--templateId',
  '--publish',
  '--json',
  '--keep',
  '--attach', '--attach-name',
];

if (has('--help')) {
  console.log(`Usage: create.js --title <text> [content source] [options]`);
  console.log(``);
  console.log(`Content source (one of, optional if --template-id provides body):`);
  console.log(`  --text <markdown>     Inline markdown — not for backticks / multiline; use --file or stdin`);
  console.log(`  --file <path>         Read markdown body from file`);
  console.log(`  stdin                 Pipe markdown via stdin`);
  console.log(`  --template-id <uuid>  Prefill from template (body used unless --text/--file/stdin given)`);
  console.log(``);
  console.log(`Options:`);
  console.log(`  --collection <id>     Target collection UUID`);
  console.log(`  --parent <id>         Parent document UUID`);
  console.log(`  --publish             Publish immediately (otherwise draft)`);
  console.log(`  --json                Output raw API response as JSON`);
  console.log(`  --keep                Keep --file/--attach paths under tmp/temp/.tmp (default: delete after success)`);
  console.log(`  --attach <file>        Attach a file to the document (repeatable)`);
  console.log(`  --attach-name <name>   Display name for the last --attach file`);
  console.log(``);
  console.log(`Source priority if multiple are provided: --file > --text > stdin > template body.`);
  process.exit(0);
}

for (const arg of args) {
  if (arg.startsWith('-') && !VALID_FLAGS.includes(arg)) {
    console.error(`Error: unknown flag "${arg}".`);
    console.error(`Allowed flags: ${VALID_FLAGS.join(', ')}`);
    process.exit(1);
  }
}

const title = get('--title');
const templateId = get('--template-id') || get('--templateId');

if (!title && !templateId) {
  console.error(`Error: --title is required (or pass --template-id and let template supply the title).`);
  console.error(`Run with --help for usage.`);
  process.exit(1);
}

const filePath = get('--file');
if (filePath && !existsSync(filePath)) {
  console.error(`Error: --file path does not exist: ${filePath}`);
  process.exit(1);
}

const attachFiles = getMulti('--attach');
for (const path of attachFiles) {
  if (!existsSync(path)) {
    console.error(`Error: attachment file not found: ${path}`);
    process.exit(1);
  }
}

let createdDocument;
const attachedLinks = [];
try {
  let text = '';
  let usedSource = null;

  if (filePath) {
    const fromFile = readFileSync(filePath, 'utf-8');
    if (fromFile.length > 0) {
      text = fromFile;
      usedSource = `--file ${filePath}`;
    }
  }

  if (!text && get('--text')) {
    text = get('--text');
    usedSource = '--text';
  }

  if (!text && !process.stdin.isTTY) {
    const fromStdin = readFileSync(0, 'utf-8');
    if (fromStdin.length > 0) {
      text = fromStdin;
      usedSource = 'stdin';
    }
  }

  // Template without override body is allowed — Outline fills from template.
  if (!text && !templateId) {
    console.error(`Error: document body is empty.`);
    console.error(`Provide one of: --text, --file, stdin, or --template-id.`);
    console.error(`Run with --help for usage.`);
    process.exit(1);
  }

  if (!text && templateId) {
    usedSource = `--template-id ${templateId}`;
  }

  const body = {};
  if (title) body.title = title;
  if (text) body.text = text;
  if (get('--collection')) body.collectionId = get('--collection');
  if (get('--parent')) body.parentDocumentId = get('--parent');
  if (templateId) body.templateId = templateId;
  if (has('--publish')) body.publish = true;

  if (attachFiles.length && !(await hasVerifiedOutlineVersion(1, 10))) {
    console.error('Warning: server-side revision protection is unverified for this Outline installation.');
  }
  const res = await makeRequest('documents.create', body);
  createdDocument = res.data;
  if (!createdDocument?.id) throw new Error('Document creation was not confirmed. Check the target collection before trying again.');
  let doc = createdDocument;

  const attachName = get('--attach-name');

  if (attachFiles.length > 0) {
    const revision = documentRevision(doc, doc.id);
    for (let i = 0; i < attachFiles.length; i++) {
      const fp = attachFiles[i];
      const ext = fp.toLowerCase().split('.').pop();
      const mimeMap = {
        pdf: 'application/pdf',
        md: 'text/markdown',
        txt: 'text/plain',
        json: 'application/json',
        csv: 'text/csv',
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        svg: 'image/svg+xml',
        xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        zip: 'application/zip',
      };
      const contentType = mimeMap[ext] || 'application/octet-stream';

      let name;
      if (i === attachFiles.length - 1 && attachName) {
        name = attachName;
      } else {
        name = fp.split(/[/\\]/).pop();
      }

      const { attachment } = await uploadAttachment({
        filePath: fp,
        name,
        contentType,
        documentId: doc.id,
      });

      if (!attachment?.id) throw new Error('Attachment upload was not confirmed.');
      const link = `[${attachment.name || name}](/api/attachments.redirect?id=${attachment.id})`;
      attachedLinks.push(link);
    }

    const attachText = '\n\n---\n\n**Attachments:**\n' + attachedLinks.map(l => `- ${l}`).join('\n');
    const updated = await updateAtRevision(makeRequest, doc.id, revision, {
      text: attachText,
      editMode: 'append',
      done: true,
    });
    if (updated.data.revision <= revision) throw new Error('Outline did not confirm a new revision for the attachment links.');
    doc = updated.data;
  }

  let breadcrumb = null;
  try {
    breadcrumb = await getDocumentBreadcrumb(doc);
  } catch {
    /* non-fatal */
  }

  const cleaned = unlinkTempSources(
    [filePath, ...attachFiles],
    { keep: has('--keep') }
  );

  if (has('--json')) {
    console.log(JSON.stringify({ ...res, data: doc, breadcrumb, cleaned }, null, 2));
    process.exit(0);
  }

  console.log(`✅ Document created\n`);
  console.log(`ID: ${doc.id}`);
  console.log(`Title: ${doc.title}`);
  console.log(`Status: ${doc.publishedAt ? 'published' : 'draft'}`);
  console.log(`Source: ${usedSource}`);
  if (templateId) console.log(`Template: ${templateId}`);
  if (breadcrumb?.path) console.log(`Path: ${breadcrumb.path}`);
  console.log(`URL: ${doc.url || 'N/A'}`);
  if (attachedLinks.length > 0) {
    console.log(`Attachments: ${attachedLinks.length} file(s) attached`);
    attachedLinks.forEach(l => console.log(`  - ${l}`));
  }
  printCleaned(cleaned);
} catch (e) {
  if (createdDocument?.id && attachFiles.length) {
    const recovery = `Read document ${createdDocument.id} and check its attachment links before continuing. Use the existing document; do not run create again.`;
    if (has('--json')) {
      console.log(JSON.stringify({
        status: 'partial',
        documentId: createdDocument.id,
        url: createdDocument.url,
        uploadedLinks: attachedLinks,
        error: e.message,
        recovery,
      }, null, 2));
    } else {
      console.error(`Document created: ${createdDocument.id}. Attachments were not confirmed. ${e.message}`);
      if (attachedLinks.length) console.error(`Uploaded links:\n${attachedLinks.join('\n')}`);
      console.error(recovery);
    }
  } else {
    console.error(`Error: ${e.message}`);
  }
  process.exit(1);
}
