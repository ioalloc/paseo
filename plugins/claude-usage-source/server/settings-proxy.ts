import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import tls from "node:tls";
import { z } from "zod";
import { readJson } from "./stores.js";

/** The part of `fetch` the usage source calls; `fetch` itself satisfies it. */
export type HttpGet = (url: string, init: HttpGetInit) => Promise<Response>;

export interface HttpGetInit {
  signal: AbortSignal;
  headers: Record<string, string>;
}

/** Turns the raw tunnel into the connection the request is sent over. */
export type SecureTunnel = (tunnel: Duplex, servername: string) => Duplex;

const SettingsSchema = z.object({ env: z.record(z.string(), z.unknown()).optional() });

// Lowercase wins, as in the daemon's own proxy policy (packages/server/src/server/network).
const HTTPS_PROXY_VARIABLES = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"] as const;
const NO_PROXY_VARIABLES = ["no_proxy", "NO_PROXY"] as const;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
// Settings are reread on every request; warn about each unusable variable once.
const warnedVariables = new Set<string>();

/**
 * The proxy that Claude Code uses for HTTPS requests to `host`, from the `env` block of
 * `settings.json` in its config directory. Null when those settings set no usable proxy for
 * `host`, so the request keeps the daemon's own network policy.
 */
export async function readSettingsProxy(configDir: string, host: string): Promise<URL | null> {
  const raw = await readJson(join(configDir, "settings.json"));
  if (raw === null) return null;
  const settings = SettingsSchema.safeParse(raw);
  if (!settings.success || !settings.data.env) return null;
  const env = settings.data.env;
  const noProxy = firstString(env, NO_PROXY_VARIABLES);
  if (noProxy !== undefined && bypassesProxy(noProxy, host)) return null;
  for (const variable of HTTPS_PROXY_VARIABLES) {
    const value = env[variable];
    if (typeof value !== "string" || !value.trim()) continue;
    const proxy = parseProxy(value.trim());
    if (proxy) return proxy;
    const warning = `${configDir}\0${variable}`;
    if (warnedVariables.has(warning)) continue;
    warnedVariables.add(warning);
    // Name the variable only: the value can carry proxy credentials.
    console.warn(`Ignoring unsupported ${variable} in ${join(configDir, "settings.json")}`);
  }
  return null;
}

function firstString(
  env: Record<string, unknown>,
  variables: readonly string[],
): string | undefined {
  for (const variable of variables) {
    const value = env[variable];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function parseProxy(value: string): URL | null {
  try {
    const url = new URL(value.includes("://") ? value : `http://${value}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return url;
  } catch {
    return null;
  }
}

function bypassesProxy(noProxy: string, host: string): boolean {
  const target = host.toLowerCase();
  return noProxy.split(/[,\s]+/).some((entry) => {
    const pattern = entry
      .trim()
      .toLowerCase()
      .replace(/:\d+$/, "")
      .replace(/^\*?\./, "");
    if (!pattern) return false;
    return pattern === "*" || target === pattern || target.endsWith(`.${pattern}`);
  });
}

function secureTunnel(tunnel: Duplex, servername: string): Duplex {
  return tls.connect({ socket: tunnel, servername });
}

/** GETs HTTPS URLs through an HTTP CONNECT tunnel on `proxy`. */
export function proxyGet(proxy: URL, secure: SecureTunnel = secureTunnel): HttpGet {
  return async (url, { signal, headers }) => {
    const target = new URL(url);
    const tunnel = await openTunnel(proxy, target, signal);
    try {
      const connection = secure(tunnel, target.hostname);
      // The CONNECT request stops listening to the socket it hands over, and an unheard socket
      // error would take down the daemon. Fail the request that runs over the tunnel instead.
      if (connection !== tunnel) tunnel.on("error", (error) => connection.destroy(error));
      return await getOverTunnel(connection, target, headers, signal);
    } finally {
      tunnel.destroy();
    }
  };
}

function withoutBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function openTunnel(proxy: URL, target: URL, signal: AbortSignal): Promise<Duplex> {
  const authority = `${target.hostname}:${target.port || 443}`;
  const headers: Record<string, string> = { host: authority };
  if (proxy.username || proxy.password) {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    headers["proxy-authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
  }
  const secureProxy = proxy.protocol === "https:";
  const request = (secureProxy ? https : http).request({
    host: withoutBrackets(proxy.hostname),
    port: proxy.port || (secureProxy ? 443 : 80),
    method: "CONNECT",
    path: authority,
    headers,
    signal,
    agent: false,
  });
  return new Promise((resolve, reject) => {
    request.once("connect", (response, socket) => {
      if (response.statusCode === 200) {
        resolve(socket);
        return;
      }
      socket.destroy();
      reject(new Error(`Proxy refused the tunnel to ${authority} with ${response.statusCode}`));
    });
    request.on("error", reject);
    request.end();
  });
}

async function getOverTunnel(
  connection: Duplex,
  target: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  const request = https.request({
    host: target.hostname,
    port: 443,
    defaultPort: 443,
    path: `${target.pathname}${target.search}`,
    method: "GET",
    headers,
    signal,
    // With no agent, the request runs over this connection instead of opening its own.
    createConnection: () => connection,
  });
  const responded = new Promise<http.IncomingMessage>((resolve, reject) => {
    request.once("response", resolve);
    request.on("error", reject);
  });
  request.end();
  const response = await responded;
  const body = await buffer(response);
  const responseHeaders = new Headers();
  for (let index = 0; index + 1 < response.rawHeaders.length; index += 2) {
    responseHeaders.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!);
  }
  const status = response.statusCode ?? 0;
  return new Response(NULL_BODY_STATUSES.has(status) ? null : new Uint8Array(body), {
    status,
    statusText: response.statusMessage,
    headers: responseHeaders,
  });
}
