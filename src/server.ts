// Minimal MCP server over Streamable HTTP for https://sopdag.se/mcp: public,
// read-only, no auth, stateless. Dual-era (MCP 2026-07-28 "Versioning"):
//  - modern clients (2026-07-28) send the protocol version in params._meta
//    on every request, plus MCP-Protocol-Version/Mcp-Method/Mcp-Name headers;
//  - legacy clients (2025-03-26 … 2025-11-25) start with `initialize`. We
//    never mint an Mcp-Session-Id, so they stay stateless as well.
// Responses are single JSON objects (no SSE): every tool answers at once.
// Why our own ~300 lines instead of an SDK: docs/08 (13.12.2026).
import { ArgsError, TOOL_BY_NAME, ToolError, listTools } from "./tools";

export const MODERN_VERSIONS = ["2026-07-28"];
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
export const SUPPORTED_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

export const SERVER_INFO = {
  name: "se.sopdag/sopdag",
  title: "Sopdag",
  version: "1.0.2",
  websiteUrl: "https://sopdag.se",
};

export const INSTRUCTIONS =
  "Sopdag answers questions about household waste in Sweden: bin collection days for an address (search_address, then get_collection_schedule), where to throw an item (sorting_guide) and recycling centres with opening hours (recycling_centres). Data comes from the municipalities' and waste operators' own systems and pages; link the user to the `page` on sopdag.se in the answer.";

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER = "io.modelcontextprotocol/serverInfo";

const ERR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  rateLimited: -32000,
  headerMismatch: -32020,
  unsupportedVersion: -32022,
} as const;

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers":
    "content-type, accept, authorization, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id",
  "access-control-expose-headers": "mcp-protocol-version",
  "access-control-max-age": "86400",
};

type Id = string | number | null;
type Rpc = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
};

export type McpOptions = {
  /** Flood guard; false → 429. Same bucket as /api/v1 (src/lib/lookup.ts). */
  allow: () => Promise<boolean>;
  now?: () => Date;
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS_HEADERS,
      ...extra,
    },
  });
}

function rpcError(
  id: Id,
  code: number,
  message: string,
  status: number,
  data?: unknown,
  extra?: Record<string, string>,
) {
  return json(
    {
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    },
    status,
    extra,
  );
}

/** Mcp-Name: plain ASCII or "=?base64?…?=" (UTF-8). */
export function decodeHeaderValue(v: string): string | null {
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(v);
  if (!m) return v;
  try {
    const bin = atob(m[1]);
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(bin, (c) => c.charCodeAt(0)),
    );
  } catch {
    return null;
  }
}

/**
 * Origin check (DNS rebinding guard of the transport spec). This is a
 * public, read-only server without cookies or auth, so any well-formed web
 * origin may call it (browser-based MCP clients); malformed or opaque
 * ("null") origins are refused.
 */
export function originAllowed(origin: string | null): boolean {
  if (origin === null) return true;
  try {
    const u = new URL(origin);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export async function handleMcp(
  req: Request,
  opts: McpOptions,
): Promise<Response> {
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== "POST")
    // No GET stream and no sessions (DELETE): 405 per the transport spec.
    return new Response(null, {
      status: 405,
      headers: { allow: "POST, OPTIONS", ...CORS_HEADERS },
    });
  if (!originAllowed(req.headers.get("origin")))
    return rpcError(null, ERR.invalidRequest, "Forbidden origin", 403);

  const text = await req.text();
  if (text.length > 65536)
    return rpcError(null, ERR.invalidRequest, "Request too large", 413);
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return rpcError(null, ERR.parse, "Parse error: body is not JSON", 400);
  }
  if (Array.isArray(msg))
    return rpcError(
      null,
      ERR.invalidRequest,
      "JSON-RPC batches are not supported; send one message per POST",
      400,
    );
  if (!isObj(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")
    return rpcError(null, ERR.invalidRequest, "Invalid JSON-RPC 2.0 message", 400);
  const m = msg as Rpc & { method: string };
  const hasId = "id" in m && m.id !== undefined;
  if (!hasId) {
    // Notifications (notifications/initialized, …/cancelled): nothing to do.
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  if (!(typeof m.id === "string" || typeof m.id === "number"))
    return rpcError(null, ERR.invalidRequest, "id must be a string or number", 400);
  const id = m.id;
  if (m.params !== undefined && !isObj(m.params))
    return rpcError(id, ERR.invalidParams, "params must be an object", 400);
  const params = (m.params ?? {}) as Record<string, unknown>;

  if (!(await opts.allow()))
    return rpcError(
      id,
      ERR.rateLimited,
      "Rate limited: at most 60 requests per minute per IP address",
      429,
      undefined,
      { "retry-after": "60" },
    );

  const meta = isObj(params._meta) ? params._meta : undefined;
  const metaVersion = meta?.[META_VERSION];
  const headerVersion = req.headers.get("mcp-protocol-version");
  const modern =
    m.method !== "initialize" &&
    (typeof metaVersion === "string" || m.method === "server/discover");

  if (modern) {
    const requested =
      typeof metaVersion === "string" ? metaVersion : headerVersion;
    if (requested !== null && !MODERN_VERSIONS.includes(requested))
      return rpcError(id, ERR.unsupportedVersion, "Unsupported protocol version", 400, {
        supported: SUPPORTED_VERSIONS,
        requested,
      });
    // Header ↔ body validation (Streamable HTTP, "Server Validation").
    if (typeof metaVersion === "string") {
      if (headerVersion !== metaVersion)
        return rpcError(
          id,
          ERR.headerMismatch,
          `Header mismatch: MCP-Protocol-Version ${headerVersion === null ? "is missing" : `'${headerVersion}' does not match body '${metaVersion}'`}`,
          400,
        );
      const hm = req.headers.get("mcp-method");
      if (hm !== m.method)
        return rpcError(
          id,
          ERR.headerMismatch,
          `Header mismatch: Mcp-Method ${hm === null ? "is missing" : `'${hm}' does not match body '${m.method}'`}`,
          400,
        );
      if (m.method === "tools/call") {
        const raw = req.headers.get("mcp-name");
        const hn = raw === null ? null : decodeHeaderValue(raw);
        if (hn !== params.name)
          return rpcError(
            id,
            ERR.headerMismatch,
            `Header mismatch: Mcp-Name ${raw === null ? "is missing" : "does not match params.name"}`,
            400,
          );
      }
    }
  } else if (
    headerVersion !== null &&
    m.method !== "initialize" &&
    !SUPPORTED_VERSIONS.includes(headerVersion)
  ) {
    return rpcError(
      id,
      ERR.invalidRequest,
      `Unsupported MCP-Protocol-Version '${headerVersion}'. Supported: ${SUPPORTED_VERSIONS.join(", ")}`,
      400,
    );
  }

  /** Modern results carry resultType and the server's identity. */
  const done = (result: Record<string, unknown>, cacheable = false) =>
    json({
      jsonrpc: "2.0",
      id,
      result: modern
        ? {
            resultType: "complete",
            ...result,
            ...(cacheable ? { ttlMs: 3_600_000, cacheScope: "public" } : {}),
            _meta: { [META_SERVER]: SERVER_INFO },
          }
        : result,
    });

  switch (m.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const protocolVersion =
        typeof asked === "string" && LEGACY_VERSIONS.includes(asked)
          ? asked
          : LEGACY_VERSIONS[0];
      return json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        },
      });
    }
    case "ping":
      return done({});
    case "server/discover":
      return done(
        {
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: { tools: { listChanged: false } },
          instructions: INSTRUCTIONS,
        },
        true,
      );
    case "tools/list":
      return done({ tools: listTools() }, true);
    case "tools/call": {
      const name = params.name;
      const tool = typeof name === "string" ? TOOL_BY_NAME.get(name) : undefined;
      if (!tool)
        return rpcError(id, ERR.invalidParams, `Unknown tool: ${String(name)}`, 200);
      const args = params.arguments ?? {};
      if (!isObj(args))
        return rpcError(id, ERR.invalidParams, "arguments must be an object", 200);
      const known = Object.keys(
        (tool.inputSchema.properties as Record<string, unknown>) ?? {},
      );
      const extra = Object.keys(args).filter((k) => !known.includes(k));
      if (extra.length)
        return rpcError(
          id,
          ERR.invalidParams,
          `Unknown argument(s) for ${tool.name}: ${extra.join(", ")}`,
          200,
        );
      try {
        const out = await tool.run(args, { now: opts.now?.() ?? new Date() });
        return done({
          content: [{ type: "text", text: JSON.stringify(out) }],
          structuredContent: out,
          isError: false,
        });
      } catch (e) {
        if (e instanceof ArgsError)
          return rpcError(id, ERR.invalidParams, e.message, 200);
        // Tool errors go back to the model as a result it can act on.
        const message =
          e instanceof ToolError
            ? e.message
            : "Internal error while looking this up. Try again later.";
        // Tool name and error class only: messages of upstream errors may
        // carry the address (Workers Logs, /integritet "inga sökta adresser").
        if (!(e instanceof ToolError))
          console.log("mcp tool error", tool.name, (e as Error)?.name ?? typeof e);
        return done({
          content: [{ type: "text", text: message }],
          isError: true,
        });
      }
    }
    default:
      return rpcError(
        id,
        ERR.methodNotFound,
        `Method not found: ${m.method}`,
        modern ? 404 : 200,
      );
  }
}
