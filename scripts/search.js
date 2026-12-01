#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { makeRequest, getBreadcrumbsForDocuments, hasVerifiedOutlineVersion, useInstance } from './lib/outline-api.js';
import { buildSearchBody } from './lib/search-query.js';

try {
  const { values } = parseArgs({
    args: process.argv.slice(2).map(arg => arg.startsWith('-i=') ? '--instance=' + arg.slice(3) : arg),
    options: {
      query: { type: 'string' },
      collection: { type: 'string' },
      within: { type: 'string' },
      'created-by': { type: 'string' },
      'date-filter': { type: 'string' },
      instance: { type: 'string', short: 'i' },
      limit: { type: 'string' },
      json: { type: 'boolean' },
      'no-breadcrumb': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('Usage: search.js [--query <text>] [--collection <uuid>] [--within <document-uuid>] [--created-by <user-uuid>] [--date-filter <day|week|month|year>] [--instance <name>] [--limit N] [--json] [--no-breadcrumb]');
    console.log('Supply search text or at least one filter. --within includes the document and its descendants. --created-by filters by original author.');
    process.exit(0);
  }
  const body = buildSearchBody(values);
  if (values.instance) useInstance(values.instance);
  if ((values['created-by'] || !body.query) && !await hasVerifiedOutlineVersion(1, 13)) {
    throw new Error('Author and filter-only searches require a verified Outline 1.13 or newer. Check the instance version or search by keyword.');
  }
  const res = await makeRequest('documents.search', body);
  const results = res.data || [];
  const docs = results.map((r) => r.document).filter(Boolean);

  let breadcrumbs = new Map();
  if (!values['no-breadcrumb'] && docs.length > 0) {
    try {
      // Cap parent walks for large result sets — still useful for top hits
      breadcrumbs = await getBreadcrumbsForDocuments(docs.slice(0, 25));
    } catch {
      /* non-fatal */
    }
  }

  if (values.json) {
    const enriched = results.map((r) => ({
      ...r,
      breadcrumb: r.document?.id ? breadcrumbs.get(r.document.id) || null : null,
    }));
    console.log(JSON.stringify({ ...res, data: enriched }, null, 2));
    process.exit(0);
  }

  console.log(`Found ${results.length} results:\n`);
  results.forEach((r, i) => {
    const doc = r.document;
    const bc = doc?.id ? breadcrumbs.get(doc.id) : null;
    console.log(`[${i + 1}] ${doc.title}`);
    if (bc?.path) {
      console.log(`    Path: ${bc.path}`);
    } else if (doc.collection) {
      console.log(`    Collection: ${doc.collection.name || 'N/A'}`);
    }
    console.log(`    ID: ${doc.id}`);
    console.log(`    Updated: ${doc.updatedAt?.slice(0, 10) || 'N/A'}`);
    if (r.context) console.log(`    Context: ${r.context}`);
    console.log(`    URL: ${doc.url || 'N/A'}\n`);
  });
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
