import { type LookupAddress, lookup } from 'node:dns'
import { request } from 'node:https'
import { BlockList, type LookupFunction, isIP } from 'node:net'
import { CatalogSourceError } from './catalog-read.ts'

// Reads an address a company typed. The server must never be used to reach what is not public
// (our own network, the cloud's metadata service): every address the name resolves to is checked,
// and the connection goes to exactly those, so a name cannot change its answer in between.

const TIMEOUT_MS = 10_000
const MAX_BODY_BYTES = 5 * 1024 * 1024

export interface PublicResponse {
  status: number
  /** Lower-case names; a repeated header keeps its first value. */
  headers: Record<string, string>
  body: string
}

export type PublicGet = (url: string, headers: Record<string, string>) => Promise<PublicResponse>

// One list per family: together, blocking the mapped range («::ffff:…») would block all of IPv4.
const PRIVATE = { ipv4: new BlockList(), ipv6: new BlockList() }
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE.ipv4.addSubnet(network, prefix, 'ipv4')
// Loopback and IPv4 written as IPv6 in every form (mapped, NAT64, 6to4, Teredo) are refused whole.
for (const [network, prefix] of [
  ['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) PRIVATE.ipv6.addSubnet(network, prefix, 'ipv6')

/** Whether an IP address is on the public Internet. */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address)
  if (!version) return false
  const family = version === 6 ? 'ipv6' : 'ipv4'
  return !PRIVATE[family].check(address, family)
}

const privateAddress = () => new CatalogSourceError('Catalog source address is not public', null, null, 'catalog_url_private')

/** An https address with no user or password in it, normalized; anything else is refused. */
export function parsePublicUrl(text: string): URL {
  const invalid = () => new CatalogSourceError('Catalog source address is not valid', null, null, 'catalog_url_invalid')
  if (!URL.canParse(text)) throw invalid()
  const url = new URL(text)
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) throw invalid()
  url.hash = ''
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && !isPublicAddress(host)) throw privateAddress()
  return url
}

/** dns.lookup that fails when any of the name's addresses is not public. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, '', 4)
    const first = addresses[0]
    if (!first || addresses.some((a) => !isPublicAddress(a.address))) return callback(privateAddress(), '', 4)
    if (options.all) callback(null, addresses)
    else callback(null, first.address, first.family)
  })
}

/** One GET. Redirects are not followed: they could lead the key, or us, somewhere else. */
export const publicGet: PublicGet = (address, headers) => {
  const url = parsePublicUrl(address)
  return new Promise((resolve, reject) => {
    const fail = (error: unknown) => reject(error instanceof CatalogSourceError ? error : new CatalogSourceError(`Catalog source unreachable (${failureName(error)})`, null))
    const req = request(
      url,
      { method: 'GET', lookup: publicLookup, signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json', 'accept-encoding': 'identity', 'user-agent': 'Vortomi/1.0', ...headers } },
      (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_BODY_BYTES) {
            fail(new CatalogSourceError('Catalog source answer is too large', response.statusCode ?? null, null, 'catalog_too_large'))
            req.destroy()
          } else chunks.push(chunk)
        })
        response.on('error', fail)
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, Array.isArray(value) ? (value[0] ?? '') : (value ?? '')])),
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', fail)
    req.end()
  })
}

/** Timeout, refused, unknown host...: the network's own code, which says where it broke. */
function failureName(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown'
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? `${error.name} ${code}` : error.name
}
