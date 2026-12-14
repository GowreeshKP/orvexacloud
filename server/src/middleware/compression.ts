import { brotliCompress, gzip, constants } from 'zlib'
import type { NextFunction, Request, Response } from 'express'

const MIN_BYTES = 860

function pickEncoding(header: string): 'br' | 'gzip' | null {
  if (/\bbr\b/.test(header)) return 'br'
  if (/\bgzip\b/.test(header)) return 'gzip'
  return null
}

/** Compress JSON/text responses. Skips already-encoded bodies and binary media. */
export function compression() {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'HEAD') {
      next()
      return
    }
    const encoding = pickEncoding(String(req.headers['accept-encoding'] || ''))
    if (!encoding) {
      next()
      return
    }

    const chunks: Buffer[] = []
    const originalWrite = res.write.bind(res)
    const originalEnd = res.end.bind(res)

    res.write = ((chunk: unknown, enc?: BufferEncoding | (() => void), cb?: () => void) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8'))
      if (typeof enc === 'function') enc()
      else if (typeof cb === 'function') cb()
      return true
    }) as typeof res.write

    res.end = ((chunk?: unknown, enc?: BufferEncoding | (() => void), cb?: () => void) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8'))
      const body = Buffer.concat(chunks)
      const type = String(res.getHeader('Content-Type') || '')
      const skip =
        res.getHeader('Content-Encoding') ||
        body.length < MIN_BYTES ||
        /^(image|audio|video|font)\//.test(type) ||
        type.includes('octet-stream')

      const finish = (buf: Buffer, used?: string) => {
        if (used) {
          res.setHeader('Content-Encoding', used)
          res.setHeader('Vary', 'Accept-Encoding')
        }
        res.setHeader('Content-Length', String(buf.length))
        originalWrite(buf)
        return originalEnd(typeof enc === 'function' ? enc : cb)
      }

      if (skip) return finish(body)

      const done = (err: Error | null, out: Buffer) => {
        if (err) return finish(body)
        return finish(out, encoding)
      }
      if (encoding === 'br') {
        brotliCompress(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }, done)
      } else {
        gzip(body, { level: 6 }, done)
      }
      return res
    }) as typeof res.end

    next()
  }
}
