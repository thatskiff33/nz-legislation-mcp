# nz-legislation-mcp

Unofficial Model Context Protocol (MCP) server for the New Zealand Legislation API
(`api.legislation.govt.nz`). Search and read NZ Acts, Bills and secondary legislation
from Claude, ChatGPT/Codex, Cursor, Grok and other MCP clients, using your own API key.

**Status:** released. Available on npm as `nz-legislation-mcp`, as a Claude Desktop bundle on the
[GitHub releases](https://github.com/thatskiff33/nz-legislation-mcp/releases) page, and as the container image
`ghcr.io/thatskiff33/nz-legislation-mcp`.

Not an official Parliamentary Counsel Office product. Always check the official
version on [legislation.govt.nz](https://www.legislation.govt.nz) before relying on it.

## What it can do

| Tool                    | What it does                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `search_legislation`    | Find Acts, Bills, secondary legislation and amendment papers by title, full text or filters.                  |
| `get_legislation`       | One work or version, including the version in force on a past date (`as_at`).                                 |
| `list_versions`         | The point-in-time version history of a work.                                                                  |
| `get_table_of_contents` | Parts, subparts, sections and schedules, each with its provision ID where it has one.                         |
| `get_provision_text`    | The text of a section, schedule clause or schedule (or, by its ID, a part or subpart), from the official XML. |
| `compare_versions`      | What changed in a provision between two versions or dates.                                                    |
| `get_api_quota`         | How much of your daily API quota was left when the API last answered (makes no API call).                     |

For clients that support them, there are also:

- Resources you can attach as context: `legislation://version/{version_id}/contents`,
  `.../section/{section}`, `.../schedule/{schedule}` and `.../provision/{provision_id}` (for
  example `legislation://version/act_public_1976_33_en_2014-01-01/section/6A`, or the same
  section by its ID, `.../provision/DLM5865754`).
- Two prompts: `find_provision` (find and quote the provision on a topic) and `what_changed`
  (how legislation, or one provision, has changed since a date).

## Provision IDs and links

The official XML gives elements an ID, such as `DLM1512304` or (for newer ones) `LMS268933`. In
the Acts this project checked (two documents of the Income Tax Act 2007 and one of the Secondary
Legislation Act 2021), every section, subpart and schedule had an ID, and all but one part. Other
kinds of legislation have not been checked. The Parliamentary Counsel Office (PCO) said by email
on 17 December 2026 (summarised here) that a DLM ID is unique across the corpus and stable across
versions, that newer IDs may start with LMS, and that an element keeps the ID it was first given
for its whole lifetime, from version to version. The server returns these IDs and accepts them:

- `get_table_of_contents` gives each entry's `provision_id` (null where the entry has none).
- `get_provision_text` and `compare_versions` return, for the provision they read:
  - `provision_id`: its ID, or null if the XML gives it none.
  - `provision_permalink`: a dated link to the provision in exactly the version that was read.
    Use this one in citations.
  - `latest_url`: an address that, PCO said, the legislation website redirects to the newest
    version that contains the provision. It is not tied to one dated version, so what it shows
    can change.
- Both tools accept `provision_id` in place of `section`, `schedule`, `part` and `subpart`
  (give an ID or labels, not both). An ID picks one provision where a label repeats, such as
  clause numbers that restart in each part of a schedule. It can also select a whole part or
  subpart, which labels cannot. Subsections and paragraphs had no ID in the Acts checked.
- `compare_versions` by ID looks for the same ID in both versions. If both have it but under a
  different label, or (for a schedule clause, part or subpart) in a different part or schedule,
  it compares the two as one provision, gives both descriptions, and says the provision appears
  to have been renumbered or moved. When only one of the two versions has the ID, it says which,
  without saying why.

Limits to know about:

- The links are null when a provision has no ID, and for agency-published records, which have no
  official website address.
- The server builds `latest_url` but never opens it. Your browser follows it, and where it
  lands is decided by the legislation website. The redirect behind it is website behaviour, not
  a documented API feature, and this project has checked it on two addresses only.
- A dated link can stop working if PCO republishes a version under a new ID. This is this
  project's reading of how versions are published, not something PCO has said.
- Not checked: whether an ID is kept when a provision is repealed and replaced, instead of
  amended; a real provision keeping its ID through a change of label (the tests for that use an
  invented Act); what `latest_url` does for an ID that is no longer in the newest version; bills,
  amendment papers and secondary legislation; and documents published without IDs, if there are
  any. See [docs/api-notes.md](docs/api-notes.md).

## Quick start

You need Node.js 22 or later and your own Legislation API key. Request one by email to
contact@pco.govt.nz (see [legislation.govt.nz/developer-api](https://www.legislation.govt.nz/developer-api/)).
The key is personal: PCO's terms do not allow it to be shared.

1. Save your key once. Input is hidden, the key is checked with the API, and it is stored
   in a file only you can read:

   ```sh
   npx -y nz-legislation-mcp setup
   ```

   If your terminal can't hide typing (for example Git Bash on Windows), setup stops
   without reading the key: use PowerShell or Windows Terminal, or pipe it from a file with `--key-stdin < keyfile`.

2. Add the server to your AI client. For example, Claude Code:

   ```sh
   claude mcp add --transport stdio --scope user nz-legislation -- npx -y nz-legislation-mcp
   ```

   or Codex CLI:

   ```sh
   codex mcp add nz-legislation -- npx -y nz-legislation-mcp
   ```

3. Check it works: `npx -y nz-legislation-mcp doctor`. It exits with code 1 if a required check
   fails; a warning (for example about legislation.govt.nz) does not change the exit code.

Steps for Claude Desktop (one-click bundle), Cursor, VS Code, Gemini CLI and others are in
[docs/clients.md](docs/clients.md).

### Claude Code plugin

The plugin asks for your key and keeps it in your system's secure credential store, so you
can skip `setup`:

```sh
/plugin install nz-legislation-mcp --marketplace thatskiff33/nz-legislation-mcp
```

On Claude Code versions before 2.1.275, run
`/plugin marketplace add thatskiff33/nz-legislation-mcp` and then
`/plugin install nz-legislation-mcp@nz-legislation-mcp`.

### Pinning a version

The `npx` commands above name no version, so `npx` checks npm at each start and runs the latest
release, unless a copy is installed globally, or in the current folder or a folder above it. To stay on one release,
write its version after the package name:

```sh
npx -y nz-legislation-mcp@<version>
```

Released versions are listed on the
[GitHub releases](https://github.com/thatskiff33/nz-legislation-mcp/releases) page. The
trade-off: a pinned client does not receive fixes, security fixes included, until you change the
number yourself. The Claude Code plugin and the Claude Desktop bundle are already pinned to one
release each. More in [docs/clients.md](docs/clients.md#pinning-a-version).

## Remote endpoint (ChatGPT on the web, Claude on the web, Grok)

Clients that cannot start a local program need a remote HTTPS endpoint. The server has a hardened HTTP mode that only admits you, through your own OAuth provider. See [docs/self-hosting.md](docs/self-hosting.md).

## Tested clients

Checked by hand with version 1.0.1 on 7 and 8 November 2026
([results](https://github.com/thatskiff33/nz-legislation-mcp/issues/11)). The local clients ran on Windows 11.

- Claude Code, with the `claude mcp add` command above.
- Claude Desktop, with the one-click bundle.
- The ChatGPT desktop app, running the server locally. OpenAI's documentation says it shares one configuration
  (`~/.codex/config.toml`) with Codex CLI, so the `codex mcp add` command above should also add it there. It worked in
  both a normal ChatGPT chat and the Codex side of the app.
- ChatGPT on the web, through a self-hosted endpoint with Auth0 and Google sign-in
  ([docs/self-hosting.md](docs/self-hosting.md)).

Not tested (owner decision, 8 November 2026): Codex CLI on its own, Cursor, Grok (the app or the
xAI API) and the Claude Code plugin. The other clients in [docs/clients.md](docs/clients.md),
Claude on the web or mobile, and clients on macOS or Linux were not part of these checks. Their
set-up steps have not been checked by hand.

## Caching and freshness

The Legislation API is a live view: it changes through the day as the Parliamentary Counsel
Office (PCO) publishes legislation. To answer faster and make fewer requests against your daily
quota, the server keeps results in its own memory and reuses them:

| What is kept                                                                        | For up to (default) | Setting                           |
| ----------------------------------------------------------------------------------- | ------------------- | --------------------------------- |
| Search results, the list of versions of a work, and the record of one dated version | 24 hours            | `LEGISLATION_NZ_CACHE_HOURS`      |
| Provision text read from one dated version                                          | 7 days              | `LEGISLATION_NZ_CACHE_TEXT_HOURS` |

This project's judgement is that any one Act changes rarely enough for results to be kept for
hours or days instead of being fetched again each time. The cost is freshness. Within those
times the server answers from memory without asking the API again. After PCO publishes a new version, the server can keep calling the old one the
latest for up to 24 hours (by default), and a correction to an existing version may not show in
its text for up to 7 days, unless a refresh is asked for. PCO's reply said such corrections are
made regularly and are usually minor fixes or updates to references.

- Results say when they were fetched. When any part of a result came from the cache, a note in
  the result gives the date and time (New Zealand time, marked NZDT or NZST) that the oldest
  part was fetched from PCO, and roughly how long ago that was. A result with no such note used
  no kept copy (error messages carry no note). The note is in the result's `notes`, which
  `list_versions` results now have too.
- You can ask for a refresh. Every tool that reads legislation accepts `refresh: true`, which
  uses nothing kept from before that call: it asks PCO again and replaces the kept copy. Ask
  your assistant to refresh when it matters whether something was published recently, or check
  [legislation.govt.nz](https://www.legislation.govt.nz). Text attached as a resource cannot
  ask for a refresh, so it uses a kept copy when there is one.
- You can change the lifetimes. Set `LEGISLATION_NZ_CACHE_HOURS` or
  `LEGISLATION_NZ_CACHE_TEXT_HOURS`, where you configure the server, to a number of hours
  greater than 0 and at most 8760 (one year). Decimals are allowed: `0.25` is 15 minutes.
- To turn the cache off, set `LEGISLATION_NZ_CACHE=off`. Each request then goes to the API, and
  each page of a long provision downloads the document again. The two lifetime settings are
  then not used, but they are still checked at start-up: a value that is not valid stops the
  server.
- The quota figures can be old. `get_api_quota` reports what the API said the last time it
  answered a request. A call answered from the cache makes no API request, so those figures
  can be a day or more old. The result says when they were seen (`observed_at`) and when the
  quota resets (`resets_at`).
- The cache lives only in the memory of the running server, on your own device or your own
  server. Nothing is written to disk or sent anywhere else, and it is emptied when the server
  stops. A self-hosted endpoint has one cache, used by every account you let in (which should
  be only you, because the API key is personal).
- PCO's reply of 17 December 2026 raised no concerns with API responses being cached,
  technically or under the API terms of use, and said that how much to cache is mostly up to
  the developer, depending on whether the use needs real-time data or can accept some delay.
  The reply spoke of API responses. It did not say whether different terms apply to the XML
  served from www.legislation.govt.nz, which this server reads provision text from and which
  the owner's email of 7 November 2026 asked about. That question is open. The reply was to a
  proposal for an optional cache, off by default and not shared between users, kept for up to
  1 hour (10 minutes for searches). Having the cache on by default, the
  24-hour and 7-day lifetimes, and one cache per self-hosted endpoint are this project's own
  choices, made by its owner on 18 December 2026, after that reply. See
  [docs/api-notes.md](docs/api-notes.md).

## Security and privacy

- Your key is only ever sent, as a request header, to `api.legislation.govt.nz`. It is never
  logged, put in a URL or returned to the AI client.
- The tools are read-only and only fetch from `api.legislation.govt.nz` and
  `www.legislation.govt.nz` (in remote mode the server also fetches your OAuth provider's
  discovery metadata and public signing keys).
- Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/development.md](docs/development.md).
Maintainers: release steps are in [PUBLISHING.md](PUBLISHING.md).

Licensed under Apache-2.0.
