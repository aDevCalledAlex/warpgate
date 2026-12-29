import type { IncomingMessage, ServerResponse } from 'node:http'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const previewTitleScriptPath = '/_warpgate/preview-title.js'
export const previewTitleScript = `
(() => {
  const title = document.currentScript.dataset.worktree;
  const restore = () => { if (document.title !== title) document.title = title; };
  restore();
  new MutationObserver(restore).observe(document.head, {
    childList: true, characterData: true, subtree: true
  });
})();
`

const maxHtmlBytes = 1024 * 1024

function overrideTitle(html: string, title: string): string {
  // Skip comments and raw-text elements when locating the document head and its title.
  const blocks = /<!--[\s\S]*?-->|<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>|<head(?:\s[^>]*)?>|<\/head\s*>|<title\b[^>]*>[\s\S]*?<\/title\s*>/gi
  let headEnd = 0
  for (const match of html.matchAll(blocks)) {
    const token = match[0]
    if (/^<head(?:\s|>)/i.test(token)) headEnd = match.index + token.length
    else if (headEnd && /^<title\b/i.test(token)) {
      html = html.slice(0, match.index) + html.slice(match.index + token.length)
      break
    } else if (headEnd && /^<\/head/i.test(token)) break
  }
  if (!headEnd) return html
  const escaped = title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  return html.slice(0, headEnd)
    + `<title>${escaped}</title><script defer src="${previewTitleScriptPath}" data-worktree="${escaped}"></script>`
    + html.slice(headEnd)
}

export function isPreviewNavigation(request: IncomingMessage): boolean {
  return request.method === 'GET' && !request.headers.range
    && (request.headers.accept?.includes('text/html') ?? false)
}

export async function forwardPreviewTitle(
  upstream: IncomingMessage, response: ServerResponse, title: string,
): Promise<void> {
  const headers = { ...upstream.headers }
  // The outgoing socket has its own connection and framing.
  for (const name of headers.connection?.split(',') ?? []) delete headers[name.trim().toLowerCase()]
  for (const name of ['connection', 'keep-alive', 'transfer-encoding', 'trailer', 'upgrade']) delete headers[name]

  const contentType = headers['content-type'] ?? ''
  const encoding = headers['content-encoding']
  const html = upstream.statusCode === 200 && /^text\/html(?:;|$)/i.test(contentType)
    && !/^attachment\b/i.test(headers['content-disposition'] ?? '')
    && (!/charset\s*=/i.test(contentType) || /charset\s*=\s*"?utf-8\b/i.test(contentType))
    && (!encoding || encoding === 'identity') && Number(headers['content-length'] ?? 0) <= maxHtmlBytes
  if (!html) {
    response.writeHead(upstream.statusCode ?? 502, headers)
    await pipeline(upstream, response)
    return
  }

  for (const name of ['content-length', 'etag', 'last-modified', 'content-md5', 'digest', 'content-digest', 'repr-digest']) {
    delete headers[name]
  }
  headers['cache-control'] = 'no-store'
  response.writeHead(200, headers)
  let size = 0
  let chunks: Buffer[] = []
  await pipeline(upstream, new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length
      if (size <= maxHtmlBytes) {
        chunks.push(chunk)
        done()
        return
      }
      for (const buffered of chunks) this.push(buffered)
      chunks = []
      done(null, chunk)
    },
    flush(done) {
      if (size > 0 && size <= maxHtmlBytes) this.push(overrideTitle(Buffer.concat(chunks).toString('utf8'), title))
      done()
    },
  }), response)
}
