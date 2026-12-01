#!/usr/bin/env node
// Manage file attachments on Outline. Wraps the `attachments.*` API endpoints
// (list / create / delete / redirect). One script, action picked via --action
// so the file count stays small.
//
// Note: in some Outline versions, attachments are a global pool (`documentId`
// returns null). Pass --document-id when you want a filter, omit it for the
// global list.
//
// Two-phase file transfer is shared with document create/update. A request
// with just a name and size reserves attachment metadata without sending bytes.

import { makeRequest, getClient, uploadAttachment } from './lib/outline-api.js';
import { printCleaned, unlinkTempSources } from './lib/temp-source.js';
import { statSync } from 'node:fs';
import { basename } from 'node:path';

const args = process.argv.slice(2);
const get = (flag) => {
  const i = args.indexOf(flag);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
};
const has = (flag) => args.includes(flag);

if (has('--help')) {
  console.log(`Usage: attachments.js --action list [--document-id <id>] [--json]
       attachments.js --action create --file <path> [--name <n>] [--content-type <t>] [--document-id <id>]
       attachments.js --action create --name <n> --size <bytes> [--content-type <t>]
       attachments.js --action delete --attachment-id <id>
       attachments.js --action redirect --attachment-id <id>

Actions:
  list      List attachments (optionally filtered by --document-id)
  create    Upload a file, or reserve metadata only with --name and --size
  delete    Permanently delete an attachment
  redirect  Get a temporary signed URL for downloading an attachment

Options:
  --instance|-i <name>  Outline instance (default: config.defaultInstance)
  --document-id <id>     Filter list / scope create to a document
  --attachment-id <id>   Attachment to delete or download
  --file <path>          Local file path (for create)
  --name <name>          Display name (for create; default: filename)
  --content-type <type>  MIME type (for create; auto-guessed from extension)
  --size <bytes>         File size in bytes (for create; auto-detected from --file)
  --json                 Output JSON (upload credentials are omitted)
  --keep                 Keep --file paths under tmp/temp/.tmp (default: delete after a successful upload)

Content-type auto-guess: jpg/jpeg, png, webp, gif, pdf, md, txt, json, svg, csv, html

Examples:
  bun attachments.js --action list --document-id 9a2d1298-9ae7-4169-9082-a2aef835a2e0
  bun attachments.js --action list --json
  bun attachments.js --action create --file ./diagram.png --document-id 9a2d1298-...
  bun attachments.js --action create --file ./handoff.md \\
    --name handoff.md --content-type text/markdown --document-id 9a2d1298-...`);
  process.exit(0);
}

const action = get('--action') || 'list';

try {
  if (action === 'list') {
    const body = { limit: parseInt(get('--limit') || '25', 10) };
    if (get('--document-id')) body.documentId = get('--document-id');
    const res = await makeRequest('attachments.list', body);
    const atts = res.data || [];
    if (has('--json')) {
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    }
    console.log(`Attachments: ${res.pagination?.total ?? atts.length} (showing ${atts.length})\n`);
    atts.forEach((a, i) => {
      console.log(`[${i + 1}] ${a.name}`);
      console.log(`    ID:   ${a.id}`);
      console.log(`    Type: ${a.contentType || 'unknown'}`);
      console.log(`    Size: ${a.size != null ? `${a.size} bytes` : 'N/A'}`);
      if (a.documentId) console.log(`    Doc:  ${a.documentId}`);
      if (a.url) console.log(`    URL:  ${a.url}`);
      console.log();
    });
  } else if (action === 'create') {
    const file = get('--file');
    const name = get('--name') || (file && basename(file));
    const requestedSize = get('--size');
    if (!name || (!file && requestedSize == null))
      throw new Error('Provide --file, or --name and --size to reserve metadata only.');
    if (has('--size') && (!/^\d+$/.test(requestedSize ?? '') || !Number.isSafeInteger(Number(requestedSize))))
      throw new Error('--size must be a nonnegative integer in bytes.');
    const stat = file && statSync(file);
    if (stat && !stat.isFile()) throw new Error('--file must be a regular file.');
    const size = stat ? stat.size : Number(requestedSize);
    if (stat && requestedSize != null && Number(requestedSize) !== size)
      throw new Error('--size does not match the file size.');
    const contentType = get('--content-type') || getClient().guessContentType(name);
    const documentId = get('--document-id');
    let raw, uploadStatus = null;
    if (file) {
      try {
        const result = await uploadAttachment({ filePath: file, name, contentType, documentId });
        raw = result.raw;
        if (!result.uploadStatus?.ok)
          throw Object.assign(new Error('File upload was not confirmed.'), { attachmentId: result.attachment?.id });
        uploadStatus = { ok: true, status: result.uploadStatus.status };
      } catch (error) {
        if (!error.attachmentId) throw error;
        const message = 'File upload was not confirmed. Check this attachment before retrying. The source file was kept.';
        if (has('--json')) console.log(JSON.stringify({
          data: { attachment: { id: error.attachmentId } }, uploadStatus: { ok: false, state: 'unconfirmed' },
          redirectPath: null, markdown: null, cleaned: [], error: error.message, message,
        }, null, 2));
        else console.error(`Attachment ${error.attachmentId}: ${message} ${error.message}`);
        process.exit(1);
      }
    } else {
      raw = await makeRequest('attachments.create', { name, contentType, size, ...(documentId ? { documentId } : {}) });
    }

    const a = raw.data?.attachment || raw.data;
    if (!a?.id) throw new Error('Outline did not confirm the attachment ID. Check attachments before retrying.');
    const redirectPath = `/api/attachments.redirect?id=${encodeURIComponent(a.id)}`;
    const markdown = uploadStatus ? `![${name}](${redirectPath})` : null;
    const cleaned = file ? unlinkTempSources([file], { keep: has('--keep') }) : [];
    if (has('--json')) {
      // The create response and storage receipt may contain a bearer URL, form or signed headers.
      const attachment = { id: a.id, name: a.name, contentType: a.contentType, size: a.size, documentId: a.documentId, url: redirectPath };
      console.log(JSON.stringify({
        status: raw.status, ok: raw.ok,
        data: raw.data.attachment ? { attachment } : attachment,
        uploadStatus, redirectPath, markdown, cleaned,
      }, null, 2));
      process.exit(0);
    }

    console.log(uploadStatus ? '✅ Attachment created + uploaded' : 'Attachment metadata reserved. No file was uploaded.');
    console.log(`ID:   ${a.id}`);
    console.log(`Name: ${a.name || name}`);
    console.log(`Type: ${a.contentType || contentType}`);
    console.log(`Size: ${a.size ?? size} bytes`);
    if (a.documentId) console.log(`Doc:  ${a.documentId}`);
    console.log(`Path: ${redirectPath}`);
    if (markdown) console.log(`MD:   ${markdown}`);
    if (uploadStatus) console.log(`Upload: HTTP ${uploadStatus.status}`);
    printCleaned(cleaned);
  } else if (action === 'delete') {
    const id = get('--attachment-id');
    if (!id) {
      console.error('Error: --attachment-id is required for delete.');
      process.exit(1);
    }
    await makeRequest('attachments.delete', { id });
    if (has('--json')) {
      console.log(JSON.stringify({ ok: true, id }, null, 2));
      process.exit(0);
    }
    console.log(`✅ Attachment ${id} deleted`);
  } else if (action === 'redirect') {
    const id = get('--attachment-id');
    if (!id) {
      console.error('Error: --attachment-id is required for redirect.');
      process.exit(1);
    }
    const res = await makeRequest('attachments.redirect', { id });
    const url = res.data?.url || res.data;
    if (has('--json')) {
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    }
    console.log(`Redirect URL: ${url}`);
  } else {
    console.error(`Error: unknown action "${action}". Use list, create, delete, or redirect.`);
    process.exit(1);
  }
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
