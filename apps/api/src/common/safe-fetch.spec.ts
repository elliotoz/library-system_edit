import { assertPublicDocumentUrl, fetchPublicDocument } from './safe-fetch';

describe('external document boundary', () => {
  it.each(['http://www.gutenberg.org/a', 'https://127.0.0.1/a', 'https://[::1]/a',
    'https://www.gutenberg.org.evil.example/a', 'https://www.gutenberg.org@evil.example/a',
    'https://www.gutenberg.org:8443/a'])('rejects %s', url => {
    expect(() => assertPublicDocumentUrl(url)).toThrow();
  });
  it('allows a known catalog source', () => {
    expect(() => assertPublicDocumentUrl('https://www.gutenberg.org/files/1/1.txt')).not.toThrow();
  });
  it('rejects redirects and oversized content', async () => {
    const mock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('123456789'));
    try {
      await expect(fetchPublicDocument('https://www.gutenberg.org/a', 3)).rejects.toThrow('size limit');
      expect(mock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: 'error' }));
    } finally { mock.mockRestore(); }
  });
});
