/** Outline only enforces lastRevision on versions that support conditional updates. */
export function documentRevision(document, id) {
  if (!id || document?.id !== id || !Number.isSafeInteger(document.revision) || document.revision < 1)
    throw new Error('The server did not confirm the document ID and revision.');
  return document.revision;
}

export async function updateAtRevision(request, id, revision, body) {
  if (!id || !Number.isSafeInteger(revision) || revision < 1)
    throw new Error('A confirmed document ID and positive revision are required before updating.');

  let saved;
  try {
    saved = await request('documents.update', { ...body, id, lastRevision: revision });
  } catch (error) {
    if (error.status === 404 || error.status === 409) {
      // Outline can also return 404 for a stale conditional edit. A subsequent
      // read can identify a changed revision; an unreadable page cannot.
      const current = await request('documents.info', { id }).catch(() => undefined);
      if (current?.data?.id === id && Number.isSafeInteger(current.data.revision) && current.data.revision > 0 && current.data.revision !== revision)
        throw new Error(`Revision conflict: expected ${revision}, current revision ${current.data.revision}. Read the page before editing.`);
    }
    throw new Error(`Update not confirmed${error.status ? ` (HTTP ${error.status})` : ''}. Check the page before repeating the command.`);
  }
  if (saved?.data?.id !== id || !Number.isSafeInteger(saved.data.revision) || saved.data.revision < revision)
    throw new Error('Update response did not confirm the document and revision. Check the page before repeating the command.');
  return saved;
}
