const periods = { day: '-P1D', week: '-P1W', month: '-P1M', year: '-P1Y' };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function buildSearchBody(options) {
  const query = options.query?.trim();
  const limit = Number(options.limit ?? 25);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('--limit must be a positive integer.');
  const { collection, within, 'created-by': author, 'date-filter': date } = options;
  for (const [flag, id] of Object.entries({ collection, within, 'created-by': author })) {
    if (id !== undefined && !uuid.test(id)) throw new Error(`--${flag} requires a UUID.`);
  }
  if (date !== undefined && !Object.hasOwn(periods, date)) {
    throw new Error('--date-filter must be day, week, month or year.');
  }
  if (!query && !collection && !within && !author && !date) {
    throw new Error('Provide --query or at least one search filter.');
  }

  const body = query ? { query, limit } : { limit };
  if (!author) {
    // These wire fields also support existing instances predating the filter expressions.
    if (collection) body.collectionId = collection;
    if (within) body.documentId = within;
    if (date) body.dateFilter = date;
    return body;
  }

  // Outline 1.13 requires all conditions in the same filter list when querying by author.
  const filters = [{ field: 'createdById', operator: 'eq', value: author }];
  if (collection) filters.push({ field: 'collectionId', operator: 'eq', value: collection });
  if (within) filters.push({ field: 'documentId', operator: 'eq', value: within });
  if (date) filters.push({ field: 'updatedAt', operator: 'gte', value: periods[date] });
  return { ...body, filters };
}
