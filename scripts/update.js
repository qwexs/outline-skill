#!/usr/bin/env node
import { getClient, useInstance, makeRequest, uploadAttachment, getDocumentBreadcrumb, hasVerifiedOutlineVersion } from './lib/outline-api.js';
import { documentRevision, updateAtRevision } from './lib/document-revision.js';
import { printCleaned, unlinkTempSources } from './lib/temp-source.js';
import { readFileSync, existsSync } from 'fs';
import { parseArgs } from 'node:util';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
let options;
try {
  ({ values: options } = parseArgs({
    options: {
      id: string, instance: { ...string, short: 'i', multiple: true }, title: string, text: string,
      'text-file': string, mode: string, find: string, 'find-file': string,
      'last-revision': { ...string, multiple: true }, attach: { ...string, multiple: true },
      'attach-name': string, help: boolean, keep: boolean, json: boolean,
    },
    strict: true,
  }));
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exit(1);
}
const VALID_MODES = ['replace', 'append', 'prepend', 'patch'];

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1;
    index += 1;
  }
  return count;
}

function readFlagFile(flag) {
  const filePath = options[flag.slice(2)];
  if (!filePath) return null;
  if (!existsSync(filePath)) {
    console.error(`Error: ${flag} path does not exist: ${filePath}`);
    process.exit(1);
  }
  return readFileSync(filePath, 'utf-8');
}

// Files almost always end with a newline; --find is a substring, so strip one.
function stripOneTrailingNewline(s) {
  if (s.endsWith('\r\n')) return s.slice(0, -2);
  if (s.endsWith('\n')) return s.slice(0, -1);
  return s;
}

if (options.help || !options.id) {
  console.log(`Usage: update.js --id <uuid> [--instance <name>] [--last-revision <N>] [--title <text>] [--text <markdown>] [--text-file <path>] [--mode <replace|append|prepend|patch>] [--find <markdown>] [--find-file <path>] [--json] [--keep] [--attach <file> ...] [--attach-name <name>]`);
  console.log(`Content source priority: --text-file > --text > stdin.`);
  console.log(``);
  console.log(`--last-revision <N>  Base edits on the revision returned by read.js. Without this flag, use the revision read at command start.`);
  console.log(`                     Server-side revision checks require an Outline version supporting lastRevision.`);
  console.log(`Modes:`);
  console.log(`  replace   Replace entire document body (must be explicit)`);
  console.log(`  append    Append text to end (uses editMode=append)`);
  console.log(`  prepend   Prepend text to beginning (uses editMode=prepend)`);
  console.log(`  patch     Surgical replace: find exact --find markdown, replace with --text`);
  console.log(`            Preserves rich formatting outside the matched region (MCP-style).`);
  console.log(``);
  console.log(`--text-file <path>  Read replacement markdown from a file. Prefer this (or stdin)`);
  console.log(`                    for multiline text or anything with backticks / $(...).`);
  console.log(`--find <md>         Required for --mode patch. Exact markdown substring from the doc.`);
  console.log(`                    Supplying --find/--find-file without --mode safely infers patch.`);
  console.log(`--find-file <path>  Same as --find, read from a file (one trailing newline stripped).`);
  console.log(`--keep              Keep --text-file/--find-file/--attach paths under tmp/temp/.tmp (default: delete after success)`);
  console.log(`--attach <file>     Attach a file to the document. Can be repeated.`);
  console.log(`--attach-name <n>   Display name for the last --attach file (optional).`);
  process.exit(options.help ? 0 : 1);
}

function buildUpdateBody({ title, text, mode, findText }) {
  const body = { done: true };
  if (title) body.title = title;
  if (text != null) {
    body.text = text;
    body.editMode = mode;
    if (mode === 'patch') body.findText = findText;
  }
  return body;
}

try {
  let text = readFlagFile('--text-file');
  if (text == null && options.text !== undefined) {
    text = options.text;
  }
  if (text == null && !process.stdin.isTTY) {
    const input = readFileSync(0, 'utf-8');
    // An empty stdin is common for title-only and attachment-only commands.
    if (input || options.mode || options.find || options['find-file']) text = input;
  }

  const findFromFile = readFlagFile('--find-file');
  const findText = findFromFile != null ? stripOneTrailingNewline(findFromFile) : options.find;
  // Never silently turn a text update into a destructive whole-document replace.
  // `--find` / `--find-file` is unambiguous, so preserve a convenient safe shorthand for patches.
  const mode = options.mode || (findText ? 'patch' : null);
  if (mode && !VALID_MODES.includes(mode)) {
    console.error(`Error: invalid --mode "${mode}". Allowed: ${VALID_MODES.join(', ')}`);
    process.exit(1);
  }
  if (text != null && !mode) {
    console.error(`Error: --mode is required when changing document text.`);
    console.error(`Use --mode patch --find "..." for a surgical edit, or --mode replace to overwrite the entire document.`);
    process.exit(1);
  }

  if (mode === 'patch') {
    if (!findText) {
      console.error(`Error: --find / --find-file is required when --mode patch.`);
      console.error(`Copy the exact markdown substring from the document to replace.`);
      process.exit(1);
    }
    if (text == null) {
      console.error(`Error: --text / --text-file (or stdin) is required when --mode patch.`);
      process.exit(1);
    }
  }

  const files = options.attach ?? [];
  const attachName = options['attach-name'];
  const title = options.title;
  const attachFiles = files.filter(path => {
    if (existsSync(path)) return true;
    console.error(`Warning: file not found, skipping: ${path}`);
    return false;
  });
  if (text == null && !title && !attachFiles.length)
    throw new Error('Nothing to update. Provide text, a title or a file to attach.');

  const revisions = options['last-revision'] ?? [];
  const supplied = revisions[0];
  if (revisions.length > 1 || (supplied !== undefined &&
      (!/^[1-9]\d*$/.test(supplied) || !Number.isSafeInteger(Number(supplied))))) {
    throw new Error('--last-revision expects one positive integer.');
  }
  if (options.instance) {
    const [instance] = options.instance;
    if (options.instance.length > 1 || !instance || instance === '=')
      throw new Error('--instance expects one instance name.');
    // parseArgs keeps the '=' for the legacy short form -i=name.
    useInstance(instance.replace(/^=/, ''));
  }
  if (!(await hasVerifiedOutlineVersion(1, 10))) {
    if (supplied !== undefined)
      throw new Error('Cannot guarantee --last-revision. This operation requires Outline 1.10 or later. If installation.info is unavailable, configure verifiedVersion after checking the server version. Otherwise edit the page in Outline.');
    console.error('Warning: server-side revision protection is unverified. Another editor’s changes may be overwritten.');
  }
  const lookup = options.id;
  let result = await makeRequest('documents.info', { id: lookup });
  const initial = result.data;
  const id = initial?.id;
  if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(lookup) && id?.toLowerCase() !== lookup.toLowerCase())
    throw new Error('The server returned a different document. No edit was sent.');
  const revision = documentRevision(initial, id);
  if (supplied !== undefined && Number(supplied) !== revision)
    throw new Error(`Revision conflict: expected ${supplied}, current revision ${revision}. Read the page before editing.`);
  if (mode === 'patch') {
    const matches = countOccurrences(initial.text || '', findText);
    if (matches !== 1)
      throw new Error(`--find must match exactly once in the current document; found ${matches} matches. Read the page and choose a unique Markdown fragment.`);
  }

  const links = [];
  let baseSaved = false;
  let uploading = false;
  try {
    if (text != null || title) {
      result = await updateAtRevision(makeRequest, id, revision, buildUpdateBody({ title, text, mode, findText }));
      baseSaved = true;
    }
    for (const [index, path] of files.entries()) {
      if (!attachFiles.includes(path)) continue;
      uploading = true;
      const { attachment } = await uploadAttachment({
        filePath: path,
        name: index === files.length - 1 ? attachName || undefined : undefined,
        contentType: getClient().guessContentType(path),
        documentId: id,
      });
      if (!attachment?.id || typeof attachment.name !== 'string')
        throw new Error('Attachment response did not identify the uploaded file.');
      links.push(`[${attachment.name}](/api/attachments.redirect?id=${attachment.id})`);
      uploading = false;
    }
    if (links.length) {
      const attachmentText = '\n\n---\n\n**Attachments:**\n' + links.map(link => '- ' + link).join('\n');
      result = await updateAtRevision(makeRequest, id, result.data.revision, { text: attachmentText, editMode: 'append', done: true });
    }
  } catch (error) {
    if (baseSaved || uploading || links.length) {
      const state = [
        `Partial operation on ${id}.`,
        baseSaved ? `Document edit confirmed at revision ${result.data.revision}.` : 'No initial document edit.',
        `Confirmed uploads: ${links.length}.`,
      ];
      if (uploading) state.push(error.attachmentId
        ? `Attachment allocated: ${error.attachmentId}. Its upload was not confirmed.`
        : 'The current upload may have been allocated.');
      state.push('Attachment links were not confirmed. Inspect the document and attachments before retrying.');
      console.error(state.join(' '));
    }
    throw error;
  }

  const doc = result.data;
  let breadcrumb = null;
  try {
    breadcrumb = await getDocumentBreadcrumb(doc);
  } catch {
    /* non-fatal */
  }
  const cleaned = unlinkTempSources(
    [options['text-file'], options['find-file'], ...attachFiles], { keep: options.keep }
  );
  if (options.json) {
    console.log(JSON.stringify({ ...result, breadcrumb, cleaned }, null, 2));
  } else {
    console.log('✅ Document updated\n');
    console.log(`ID: ${doc.id}`);
    console.log(`Title: ${doc.title}`);
    console.log(`Revision: ${doc.revision}`);
    if (mode) console.log(`Mode: ${mode}`);
    if (mode === 'patch' && findText) {
      const preview = findText.length > 60 ? findText.slice(0, 60) + '…' : findText;
      console.log(`Find: ${preview.replace(/\n/g, '\\n')}`);
    }
    if (breadcrumb?.path) console.log(`Path: ${breadcrumb.path}`);
    console.log(`URL: ${doc.url || 'N/A'}`);
    if (links.length) {
      console.log(`Attachments: ${links.length} file(s) attached`);
      links.forEach(link => console.log(`  - ${link}`));
    }
    printCleaned(cleaned);
  }
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
