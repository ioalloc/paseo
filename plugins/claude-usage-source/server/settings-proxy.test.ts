import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxyGet, readSettingsProxy, type SecureTunnel } from "./settings-proxy.js";

const CLAUDE_API_HOST = "api.anthropic.com";

/** Accepts a CONNECT tunnel and pipes it to a local port. */
function pipeTunnel(client: Duplex, head: Buffer, port: number): void {
  const upstream = connect(port, "127.0.0.1", () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
  client.on("error", () => upstream.destroy());
}

describe("the proxy in Claude settings", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "claude-settings-proxy-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  async function proxyFor(settings: unknown): Promise<string | null> {
    writeFileSync(join(directory, "settings.json"), JSON.stringify(settings));
    return (await readSettingsProxy(directory, CLAUDE_API_HOST))?.href ?? null;
  }

  it("is absent without settings, without env, or without a proxy variable", async () => {
    expect(await readSettingsProxy(directory, CLAUDE_API_HOST)).toBeNull();
    expect(await proxyFor({ model: "opus" })).toBeNull();
    expect(await proxyFor({ env: { ANTHROPIC_MODEL: "opus", HTTPS_PROXY: " " } })).toBeNull();
  });

  it("ignores settings.json that is not JSON", async () => {
    writeFileSync(join(directory, "settings.json"), "{");
    expect(await readSettingsProxy(directory, CLAUDE_API_HOST)).toBeNull();
  });

  it("prefers the lowercase HTTPS proxy, then falls back to the HTTP proxy", async () => {
    expect(
      await proxyFor({
        env: {
          HTTPS_PROXY: "http://upper.example:1",
          https_proxy: "http://lower.example:2",
          HTTP_PROXY: "http://plain.example:3",
        },
      }),
    ).toBe("http://lower.example:2/");
    expect(await proxyFor({ env: { HTTP_PROXY: "http://plain.example:3" } })).toBe(
      "http://plain.example:3/",
    );
  });

  it("reads a proxy without a scheme as HTTP and keeps its credentials", async () => {
    expect(await proxyFor({ env: { HTTPS_PROXY: "user:p%40ss@corp.example:8080" } })).toBe(
      "http://user:p%40ss@corp.example:8080/",
    );
  });

  it("skips a proxy it cannot use, warning once and naming only the variable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const settings = {
      env: { https_proxy: "socks5://user:secret@corp.example:1080", HTTP_PROXY: "plain.example:3" },
    };
    expect(await proxyFor(settings)).toBe("http://plain.example:3/");
    expect(await proxyFor(settings)).toBe("http://plain.example:3/");
    expect(await proxyFor({ env: { HTTPS_PROXY: "socks5://corp.example:1080" } })).toBeNull();
    const file = join(directory, "settings.json");
    expect(warn.mock.calls).toEqual([
      [`Ignoring unsupported https_proxy in ${file}`],
      [`Ignoring unsupported HTTPS_PROXY in ${file}`],
    ]);
  });

  it.each([
    "*",
    "api.anthropic.com",
    ".anthropic.com",
    "*.anthropic.com",
    "localhost, anthropic.com:443",
  ])("leaves the request to the daemon's network when NO_PROXY is %j", async (noProxy) => {
    expect(
      await proxyFor({ env: { HTTPS_PROXY: "http://corp.example:8080", NO_PROXY: noProxy } }),
    ).toBeNull();
  });

  it("uses the proxy when NO_PROXY names only other hosts, reading lowercase first", async () => {
    expect(
      await proxyFor({
        env: { HTTPS_PROXY: "http://corp.example:8080", NO_PROXY: "localhost,notanthropic.com" },
      }),
    ).toBe("http://corp.example:8080/");
    expect(
      await proxyFor({
        env: { HTTPS_PROXY: "http://corp.example:8080", no_proxy: "localhost", NO_PROXY: "*" },
      }),
    ).toBe("http://corp.example:8080/");
  });
});

describe("a GET through the settings proxy", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function listen(server: Server): Promise<number> {
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return (server.address() as AddressInfo).port;
  }

  // The tunnel stays plain here: these servers cannot present a certificate for the Claude API.
  const plainTunnel: SecureTunnel = (tunnel) => tunnel;

  it("tunnels to the target and returns its response", async () => {
    const received: Array<{ path?: string; authorization?: string; host?: string }> = [];
    const targetPort = await listen(
      createServer((request, response) => {
        received.push({
          path: request.url,
          authorization: request.headers.authorization,
          host: request.headers.host,
        });
        response.writeHead(429, { "content-type": "application/json", "retry-after": "7" });
        response.end(JSON.stringify({ error: "rate_limited" }));
      }),
    );
    const tunnels: Array<{ authority?: string; authorization?: string }> = [];
    const proxy = createServer();
    proxy.on("connect", (request, client, head) => {
      tunnels.push({
        authority: request.url,
        authorization: request.headers["proxy-authorization"],
      });
      pipeTunnel(client, head, targetPort);
    });
    const proxyPort = await listen(proxy);

    const get = proxyGet(new URL(`http://fixture:p%40ss@127.0.0.1:${proxyPort}`), plainTunnel);
    const response = await get(`https://${CLAUDE_API_HOST}/api/oauth/usage?probe=1`, {
      signal: AbortSignal.timeout(5_000),
      headers: { Authorization: "Bearer fixture-token" },
    });

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
    expect(await response.json()).toEqual({ error: "rate_limited" });
    expect(tunnels).toEqual([
      {
        authority: `${CLAUDE_API_HOST}:443`,
        authorization: `Basic ${Buffer.from("fixture:p@ss").toString("base64")}`,
      },
    ]);
    expect(received).toEqual([
      {
        path: "/api/oauth/usage?probe=1",
        authorization: "Bearer fixture-token",
        host: CLAUDE_API_HOST,
      },
    ]);
  });

  it("fails when the proxy refuses the tunnel", async () => {
    const proxy = createServer();
    proxy.on("connect", (_request, client) => {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n");
    });
    const proxyPort = await listen(proxy);

    const get = proxyGet(new URL(`http://127.0.0.1:${proxyPort}`), plainTunnel);
    await expect(
      get(`https://${CLAUDE_API_HOST}/api/oauth/usage`, {
        signal: AbortSignal.timeout(5_000),
        headers: {},
      }),
    ).rejects.toThrow(`Proxy refused the tunnel to ${CLAUDE_API_HOST}:443 with 407`);
  });
});
