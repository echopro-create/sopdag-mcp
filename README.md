# Sopdag MCP server – Swedish bin collection days

[![mcptry](https://mcptry.com/badge/se.sopdag/sopdag)](https://mcptry.com/servers/se.sopdag/sopdag)

Remote MCP server for household waste in Sweden. It gives AI assistants the same answers as
[sopdag.se](https://sopdag.se): bin collection days for an address, where to throw an everyday item, and recycling
centres (ÅVC) with opening hours. Free, no account, no key, read-only.

- Server address: `https://sopdag.se/mcp` (Streamable HTTP, no authentication)
- Server card: <https://sopdag.se/mcp/server-card>
- Agent discovery (ARD): <https://sopdag.se/.well-known/ard.json>
- Open JSON API (OpenAPI): <https://sopdag.se/api/v1/openapi.json>
- Documentation: <https://sopdag.se/utvecklare>
- Privacy: <https://sopdag.se/en/privacy> (Swedish: <https://sopdag.se/integritet>)
- Support: kontakt@sopdag.se
- Official MCP Registry name: `se.sopdag/sopdag`

## Connect

**Claude:** Settings → Connectors → Add custom connector, paste `https://sopdag.se/mcp`. Claude Code:

```sh
claude mcp add --transport http sopdag https://sopdag.se/mcp
```

**ChatGPT:** turn on developer mode (Settings → Apps & Connectors → Advanced settings → Developer mode) and add the
address as a new connector.

**Cursor, VS Code and other clients** that read an MCP configuration:

```json
{
  "mcpServers": {
    "sopdag": { "type": "http", "url": "https://sopdag.se/mcp" }
  }
}
```

Then ask, for example: *When are the bins collected at Storgatan 10, Växjö?* · *Where do I throw a pizza box in
Uppsala?* · *Which recycling centres in Stockholm are open right now?*

## Tools

All four tools are read-only (`readOnlyHint: true`) and have a title. Full input schemas: [`tools.json`](tools.json)
(the server's `tools/list`).

| Tool | What it answers | Example arguments |
|---|---|---|
| `search_address` | Finds a street address in a municipality and returns `source` and `ref` for the schedule. If the municipality has no open address lookup, says so and links to where residents find their day. | `{"municipality": "Växjö", "address": "Storgatan 10"}` |
| `get_collection_schedule` | Upcoming collection dates per bin, with Christmas/New Year moves published by the operator. Takes `source` + `ref` from `search_address`, or just `address` (+ `municipality`). | `{"source": "ssam", "ref": "Storgatan 10, Växjö (931)"}` |
| `sorting_guide` | Where an item goes (which bin, recycling centre, pharmacy, deposit return …) from a guide of about 300 everyday items; with a municipality also its operators and their own pages. | `{"item": "pizza box", "municipality": "Uppsala"}` |
| `recycling_centres` | Recycling centres serving a municipality: address, opening hours, open right now (Swedish time), holiday hours, access and fees. | `{"municipality": "Stockholm"}` |

A municipality is given by name (`"Växjö"`) or 4-digit kommunkod (`"0780"`). Every answer comes as short text and as
JSON (`structuredContent`) with a `page` link to the same information on sopdag.se. Dates computed from the operator's
rhythm rather than listed by it are marked `estimated: true`.

Example (`search_address`, shortened):

```json
{
  "municipality": { "code": "0780", "name": "Växjö", "page": "https://sopdag.se/sophamtning/vaxjo" },
  "supported": true,
  "hits": [
    {
      "address": "Storgatan 10, Växjö",
      "source": "ssam",
      "ref": "Storgatan 10, Växjö (931)",
      "page": "https://sopdag.se/?k=0780&s=ssam&r=Storgatan+10%2C+V%C3%A4xj%C3%B6+%28931%29"
    }
  ]
}
```

## Limits and privacy

At most 60 requests per minute per IP address, shared with the open API (`/api/v1`); over the limit the server answers
HTTP 429 with `Retry-After: 60`. Questions are not stored; the IP address is only used briefly to count requests against
the limit. Need more, or building something for an association or an app? Write to kontakt@sopdag.se.

## Data sources and attribution

Collection dates come from the municipalities' and waste operators' own systems and pages; each answer names the
operator and links to the page on sopdag.se. When a municipality has no open address lookup, the answer says so instead
of guessing. The sorting guide and recycling-centre details are compiled by Sopdag from the operators' published
information, with links to their official pages.

Dates are guidance: in bad weather, breakdowns or changed routes, what the municipality or the operator announces
applies. When you show answers publicly, please credit Sopdag and link to sopdag.se.

## About this repository

This repository documents the server behind `https://sopdag.se/mcp` so that it can be read and reviewed:

- [`server.json`](server.json) – the entry in the official MCP Registry (`se.sopdag/sopdag`);
- [`tools.json`](tools.json) – the four tools with their input schemas and annotations, as served by `tools/list`;
- [`src/server.ts`](src/server.ts) – the protocol layer: JSON-RPC over Streamable HTTP, stateless, no sessions, single
  JSON responses (no SSE). It serves both legacy clients (`initialize`, protocol 2025-03-26 … 2025-11-25) and the
  2026-07-28 stateless protocol (`server/discover`, version in `_meta`, header validation).

The tool implementations (address lookups against municipal and operator sources, the sorting guide and the
recycling-centre data) live in the private repository of sopdag.se and are not included, so this repository is for
reading rather than building. The server runs as part of the sopdag.se Cloudflare Worker.

## På svenska

Sopdag är en öppen MCP-server för AI-assistenter: tömningsdagar för en adress i Sverige, var en sak ska slängas och
återvinningscentraler med öppettider. Gratis, utan konto och utan nyckel – lägg till `https://sopdag.se/mcp` som
connector i Claude, ChatGPT eller ett annat program. Mer information på <https://sopdag.se/utvecklare>.

## License

MIT, see [LICENSE](LICENSE). The data served by the server (collection dates, sorting guide, recycling centres) is not
covered by this licence; see the sources above.
