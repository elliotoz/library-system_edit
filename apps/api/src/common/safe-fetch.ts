const approvedHosts = new Set([
  'www.gutenberg.org', 'gutenberg.org', 'gutendex.com', 'openlibrary.org',
  'www.openlibrary.org', 'archive.org', 'books.google.com', 'www.googleapis.com',
  'academic.oup.com', 'www.ncbi.nlm.nih.gov', 'pubmed.ncbi.nlm.nih.gov',
  'arxiv.org', 'www.w3.org', 'www.uskudar.edu.tr', 'uskudar.edu.tr',
]);

export function assertPublicDocumentUrl(value: string): void {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !approvedHosts.has(url.hostname)) {
    throw new Error('Document URL is not an approved HTTPS source');
  }
}

export async function fetchPublicDocument(value: string, limit: number, timeout = 15000): Promise<Buffer> {
  assertPublicDocumentUrl(value);
  const response = await fetch(value, {
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    headers: { 'User-Agent': 'LibrarySystem-Documents/1.0' },
  });
  if (!response.ok || !response.body) throw new Error('Document unavailable');
  const declaredLength = Number(response.headers.get('content-length'));
  if (declaredLength > limit) {
    await response.body.cancel();
    throw new Error('Document exceeds size limit');
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      length += chunk.length;
      if (length > limit) throw new Error('Document exceeds size limit');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, length);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
