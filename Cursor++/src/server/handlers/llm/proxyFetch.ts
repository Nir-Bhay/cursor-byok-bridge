/**
 * HTTP proxy support for LLM SDK

 *
 * Use undici to package your own fetch + ProxyAgent pairing and return the custom fetch function,

 * Opts.fetch parameter passed to Anthropic / OpenAI SDK.

 *
 * TLS: Load Node.js built-in root certificate + system certificate (macOS keychain / Windows Crypt32 / Linux CA bundle),

 * Make sure the self-signed CA of the packet capture software (Charles/mitmproxy) is trusted.

 */
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import tls from 'node:tls'
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici'
import { logger } from '../../logger'

// ── System certificate reading (inline from @vscode/proxy-agent) ──


const LINUX_CA_PATHS = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/ssl/certs/ca-bundle.crt',
  '/etc/ssl/ca-bundle.pem',
  '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
]

function splitPemBundle(pem: string): string[] {
  return pem.split(/(?=-----BEGIN CERTIFICATE-----)/g).filter(c => c.trim().length > 0)
}

function readSystemCerts(): string[] {
  try {
    if (process.platform === 'darwin') {
      const stdout = execSync('/usr/bin/security find-certificate -a -p', { encoding: 'utf-8', timeout: 10_000 })
      return splitPemBundle(stdout)
    }
    if (process.platform === 'linux') {
      for (const p of LINUX_CA_PATHS) {
        try {
          return splitPemBundle(readFileSync(p, 'utf-8'))
        }
        catch {}
      }
    }
    // Windows: tls.rootCertificates on Node 20+ already contains system certificates

  }
  catch (e) {
    logger.debug({ error: (e as Error).message }, '[PROXY] failed to read system certificates')
  }
  return []
}

let caCertsCache: string[] | null = null

function getCaCerts(): string[] {
  if (caCertsCache)
    return caCertsCache
  const nodeCerts = [...(tls.rootCertificates || [])]
  const sysCerts = readSystemCerts()
  const merged = [...new Set([...nodeCerts, ...sysCerts])]
  caCertsCache = merged
  logger.info({ node: nodeCerts.length, system: sysCerts.length, merged: merged.length }, '[PROXY] loaded CA certificates')
  return merged
}

// ── Proxy Fetch ──

/**
 * Returns a fetch function independent of VS Code proxy settings for use by the LLM SDK.

 *
 * Always use undici's own fetch + Agent/ProxyAgent, bypassing VS Code's

 * @vscode/proxy-agent monkey-patch (hijack http.request).

 * BYOK LLM requests only follow the Provider's own proxyUrl configuration.

 *
 * - proxyUrl is not empty: undici fetch + ProxyAgent (go to the designated proxy)

 * - proxyUrl is empty: undici fetch + Agent (direct connection, no proxy)

 */
const DIRECT_CONNECT_TIMEOUT_MS = 20_000
const DIRECT_HEADERS_TIMEOUT_MS = 240_000
const DIRECT_BODY_TIMEOUT_MS = 180_000
const DIRECT_KEEPALIVE_TIMEOUT_MS = 30_000
const DIRECT_KEEPALIVE_MAX_TIMEOUT_MS = 120_000

let directAgentSingleton: Agent | null = null

function getDirectAgent(): Agent {
  if (!directAgentSingleton) {
    directAgentSingleton = new Agent({
      connectTimeout: DIRECT_CONNECT_TIMEOUT_MS,
      headersTimeout: DIRECT_HEADERS_TIMEOUT_MS,
      bodyTimeout: DIRECT_BODY_TIMEOUT_MS,
      keepAliveTimeout: DIRECT_KEEPALIVE_TIMEOUT_MS,
      keepAliveMaxTimeout: DIRECT_KEEPALIVE_MAX_TIMEOUT_MS,
    })
  }
  return directAgentSingleton
}

export function createProxiedFetch(proxyUrl: string | undefined): typeof globalThis.fetch {
  if (proxyUrl) {
    const ca = getCaCerts()
    const dispatcher = new ProxyAgent({
      uri: proxyUrl,
      requestTls: { ca },
      connectTimeout: DIRECT_CONNECT_TIMEOUT_MS,
      headersTimeout: DIRECT_HEADERS_TIMEOUT_MS,
      bodyTimeout: DIRECT_BODY_TIMEOUT_MS,
      keepAliveTimeout: DIRECT_KEEPALIVE_TIMEOUT_MS,
      keepAliveMaxTimeout: DIRECT_KEEPALIVE_MAX_TIMEOUT_MS,
    })
    logger.info({ proxyUrl, caCount: ca.length }, '[PROXY] LLM fetch via proxy')
    return ((input: any, init?: any) =>
      undiciFetch(input, { ...init, dispatcher })) as unknown as typeof globalThis.fetch
  }

  const dispatcher = getDirectAgent()
  return ((input: any, init?: any) =>
    undiciFetch(input, { ...init, dispatcher })) as unknown as typeof globalThis.fetch
}
