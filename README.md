<h1 align="center">
  <img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/banner.svg" width="880" height="220" alt="nz-legislation-mcp: search and read New Zealand legislation from your AI assistant.">
</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/nz-legislation-mcp"><img src="https://img.shields.io/npm/v/nz-legislation-mcp" height="20" alt="npm version"></a>
  <a href="https://github.com/thatskiff33/nz-legislation-mcp/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://github.com/thatskiff33/nz-legislation-mcp/actions/workflows/ci.yml/badge.svg?branch=main" height="20" alt="CI status on main"></a>
  <a href="https://github.com/thatskiff33/nz-legislation-mcp/blob/main/LICENSE"><img src="https://img.shields.io/github/license/thatskiff33/nz-legislation-mcp" height="20" alt="Licence: Apache-2.0"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/thatskiff33/nz-legislation-mcp"><img src="https://api.securityscorecards.dev/projects/github.com/thatskiff33/nz-legislation-mcp/badge" height="20" alt="OpenSSF Scorecard"></a>
  <a href="https://www.bestpractices.dev/projects/18414"><img src="https://www.bestpractices.dev/projects/18414/badge" height="20" alt="OpenSSF Best Practices badge"></a>
  <a href="https://github.com/thatskiff33/nz-legislation-mcp/blob/main/package.json"><img src="https://img.shields.io/node/v/nz-legislation-mcp" height="20" alt="Node.js version required"></a>
  <a href="#image-verification"><img src="https://img.shields.io/badge/container-signed%20with%20Sigstore-blue" height="20" alt="Container image signed with Sigstore"></a>
</p>

<p align="center">
  <a href="https://github.com/thatskiff33/nz-legislation-mcp/releases/latest/download/nz-legislation-mcp.mcpb"><img src="https://img.shields.io/badge/Claude_Desktop-Download_.mcpb-e0bd6e?style=for-the-badge&labelColor=13203b" height="28" alt="Claude Desktop: download the .mcpb file"></a>
  <a href="#claude-plugin"><img src="https://img.shields.io/badge/Claude_Code-Plugin-e0bd6e?style=for-the-badge&labelColor=13203b" height="28" alt="Claude Code: install the plugin"></a>
  <a href="https://cursor.com/install-mcp?name=nz-legislation&config=eyJ0eXBlIjoic3RkaW8iLCJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIm56LWxlZ2lzbGF0aW9uLW1jcCJdfQ%3D%3D"><img src="https://img.shields.io/badge/Cursor-Add_server-e0bd6e?style=for-the-badge&labelColor=13203b" height="28" alt="Add to Cursor"></a>
  <a href="https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522nz-legislation%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522nz-legislation-mcp%2522%255D%257D"><img src="https://img.shields.io/badge/VS_Code-Add_server-e0bd6e?style=for-the-badge&labelColor=13203b" height="28" alt="Add to VS Code"></a>
</p>

<p align="center">
  Claude Desktop and the plugin ask for your key. For Cursor and VS Code, first save it with
  <code>npx -y nz-legislation-mcp setup</code> (see <a href="#quick-start">Quick start</a>).
</p>

Let Claude and other AI assistants search and read New Zealand Acts, Bills and regulations,
straight from the New Zealand Legislation API, which gives access to the legislation published on
legislation.govt.nz.

## Overview

Ask your AI assistant about New Zealand legislation in everyday words. It can find legislation,
read the text of a section, see an Act as it stood on a past date, and compare two versions.

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/how-it-works-narrow.svg">
    <img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/how-it-works.svg" width="880" alt="How it works. You ask your AI assistant, such as Claude. It uses nz-legislation-mcp, which asks the NZ Legislation API run by PCO, at api.legislation.govt.nz. Your key goes only there. Text is also read from the legislation.govt.nz website, without your key. Text and links come back to you through your AI assistant.">
  </picture>
</p>

For example, you could ask:

- <img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/search.svg" width="24" height="24" align="absmiddle" alt=""> "Find New Zealand Acts with 'privacy' in the title."
- <img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/quote.svg" width="24" height="24" align="absmiddle" alt=""> "Quote the section of the Residential Tenancies Act 1986 that deals with bonds."
- <img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/calendar.svg" width="24" height="24" align="absmiddle" alt=""> "What did section CB 6 of the Income Tax Act 2007 say on 1 April 2010?"
- <img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/compare.svg" width="24" height="24" align="absmiddle" alt=""> "What has changed in that section since then?"
- <img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/contents.svg" width="24" height="24" align="absmiddle" alt=""> "Show me the table of contents of the Secondary Legislation Act 2021."

Results link to the dated version on legislation.govt.nz, where the website has one, so you can
check what the assistant tells you.

It reads legislation only. It does not cover case law or commentary.

It is an independent project, not a service of the Parliamentary Counsel Office (PCO). The
official version is on [legislation.govt.nz](https://www.legislation.govt.nz).

## Getting started

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/setup-steps-narrow.svg">
    <img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/setup-steps.svg" width="880" alt="Three steps. 1: get a key by emailing PCO. 2: install the file. Download the .mcpb file and open it in Claude Desktop. 3: ask a question in everyday words.">
  </picture>
</p>

In Claude Desktop:

1. **Get a key.**
   - Email contact@pco.govt.nz to ask for a Legislation API key. PCO explains this on its
     [developer page](https://www.legislation.govt.nz/developer-api/).
   - To use the API, you must agree to PCO's
     [terms of use](https://www.legislation.govt.nz/learn-more/legislation-data/api-terms-of-use/).
   - The key is personal: the terms do not allow it to be shared.
2. **Install the file.**
   - Open the [latest release](https://github.com/thatskiff33/nz-legislation-mcp/releases/latest)
     page. Under Assets, click `nz-legislation-mcp.mcpb` to download it.
   - Open the downloaded file with Claude Desktop, and follow its prompts.
   - Paste your key when Claude Desktop asks for it. It stores the key securely. You do not need
     to run any commands.
3. **Ask a question.**
   - Restart Claude Desktop, then try one of the example questions above.

The file contains a fixed copy of this tool and does not update itself. To move to a newer
release, download the file from that release and open it in the same way.

### Other apps

<table>
  <tr>
    <th>You use</th>
    <th>Where to start</th>
  </tr>
  <tr>
    <td><img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/desktop.svg" width="32" height="32" align="absmiddle" alt=""> Claude Desktop</td>
    <td>The steps above</td>
  </tr>
  <tr>
    <td><img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/terminal.svg" width="32" height="32" align="absmiddle" alt=""> Claude Code</td>
    <td><a href="#quick-start">Quick start</a>, or the <a href="#claude-plugin">Claude plugin</a></td>
  </tr>
  <tr>
    <td><img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/apps.svg" width="32" height="32" align="absmiddle" alt=""> The ChatGPT desktop app, Codex CLI, Cursor, VS Code, Gemini CLI</td>
    <td><a href="docs/clients.md">docs/clients.md</a></td>
  </tr>
  <tr>
    <td><img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/server.svg" width="32" height="32" align="absmiddle" alt=""> ChatGPT on the web, Claude on the web or mobile, Grok (the xAI API)</td>
    <td>A self-hosted endpoint: <a href="docs/self-hosting.md">docs/self-hosting.md</a></td>
  </tr>
</table>

## Security

<table>
  <tr>
    <td><img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/read-only.svg" width="40" height="40" align="left" alt=""><strong>It only reads.</strong><br>No tool can change anything.</td>
  </tr>
  <tr>
    <td><img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/key.svg" width="40" height="40" align="left" alt=""><strong>Your key goes only to PCO.</strong><br>Only to <code>api.legislation.govt.nz</code>. Never logged, put in a web address or sent back to your assistant.</td>
  </tr>
  <tr>
    <td><img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/globe.svg" width="40" height="40" align="left" alt=""><strong>Only the legislation websites.</strong><br><code>api.legislation.govt.nz</code> and <code>www.legislation.govt.nz</code>. A self-hosted server also contacts your sign-in provider.</td>
  </tr>
  <tr>
    <td><img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/clock.svg" width="40" height="40" align="left" alt=""><strong>Kept in memory only.</strong><br>Results for up to 24 hours, text for up to 7 days. Never written to disk. <a href="#caching">Refresh, change or turn off</a>.</td>
  </tr>
  <tr>
    <td><img src="https://raw.githubusercontent.com/thatskiff33/nz-legislation-mcp/main/docs/assets/icons/approval.svg" width="40" height="40" align="left" alt=""><strong>Releases need the owner's approval.</strong><br>Since 19 December 2026, nothing is published until the owner approves it on GitHub. Newer releases (from 1.1.1) also sign the Claude Desktop bundle; a release without <code>.sigstore.json</code> files has a checksum only. <a href="#security-details">Security details</a>.</td>
  </tr>
</table>

Found a security problem? Please report it privately: see [SECURITY.md](SECURITY.md).

## Feedback

Report bugs and ask for features in
[GitHub issues](https://github.com/thatskiff33/nz-legislation-mcp/issues).

---

## Developers

Everything from here on is for people who use a command line, run their own server, or want the
detail. Each section starts with a one-line summary. Open "Show detail" for the rest.

The server works with Claude, ChatGPT and Codex, Cursor, Grok and other MCP (Model Context
Protocol) clients. This README describes release 1.1.1. Response caching and provision IDs are new
in 1.1.0 (see [CHANGELOG.md](CHANGELOG.md)), and earlier releases do not have them.

### Installation

Four routes: npm (run with `npx`), the Claude Desktop bundle, the Claude Code plugin and the
container image.

<details>
<summary>Show detail: Installation</summary>

| Route                 | Where to get it                                                                                                     | Version                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| npm, run with `npx`   | The `nz-legislation-mcp` package                                                                                    | Latest, unless you pin it      |
| Claude Desktop bundle | `nz-legislation-mcp.mcpb` on the [GitHub releases](https://github.com/thatskiff33/nz-legislation-mcp/releases) page | Pinned to its release          |
| Claude Code plugin    | The `thatskiff33/nz-legislation-mcp` marketplace                                                                    | Pinned to the release it names |
| Container image       | `ghcr.io/thatskiff33/nz-legislation-mcp`                                                                            | Pin a digest (see below)       |

</details>

### Quick start

Node.js 22 or later and your own key: run `npx -y nz-legislation-mcp setup`, then add the server
to your AI client.

<details>
<summary>Show detail: Quick start</summary>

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

</details>

#### Claude plugin

For Claude Code: the plugin asks for your key and keeps it in your system's secure credential
store, so you can skip `setup`.

<details>
<summary>Show detail: Claude plugin</summary>

```sh
/plugin install nz-legislation-mcp --marketplace thatskiff33/nz-legislation-mcp
```

On Claude Code versions before 2.1.275, run
`/plugin marketplace add thatskiff33/nz-legislation-mcp` and then
`/plugin install nz-legislation-mcp@nz-legislation-mcp`.

</details>

#### Version pinning

The `npx` commands in Quick start run the latest release. Write a version after the package name to stay
on one release.

<details>
<summary>Show detail: Version pinning</summary>

The `npx` commands in Quick start name no version, so `npx` checks npm at each start and runs the latest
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

</details>

### Tools

Eight read-only tools to search, read, look up definitions, compare and check your quota, plus resources and prompts.

<details>
<summary>Show detail: Tools</summary>

| Tool                    | What it does                                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `search_legislation`    | Find Acts, Bills, secondary legislation and amendment papers by title, full text or filters.                         |
| `get_legislation`       | Metadata and links (not the text) for one version, including the version in force on a past date (`as_at`).          |
| `list_versions`         | The point-in-time version history of a work.                                                                         |
| `get_table_of_contents` | Parts, subparts, sections and schedules, each with its provision ID where it has one.                                |
| `get_provision_text`    | The text of a section, schedule clause or schedule (or, by its ID, a part or subpart), from the official XML.        |
| `get_definition`        | Every definition of a term in one version, with the provision it is in, without reading a whole definitions section. |
| `compare_versions`      | What changed in a provision between two versions or dates.                                                           |
| `get_api_quota`         | How much of your daily API quota was left when the API last answered (makes no API call).                            |

For clients that support them, there are also:

- Resources you can attach as context: `legislation://version/{version_id}/contents`,
  `.../section/{section}`, `.../schedule/{schedule}` and `.../provision/{provision_id}` (for
  example `legislation://version/act_public_1976_33_en_2014-01-01/section/6A`, or the same
  section by its ID, `.../provision/DLM5865754`).
- Two prompts: `find_provision` (find and quote the provision on a topic) and `what_changed`
  (how legislation, or one provision, has changed since a date).

</details>

<details>
<summary>Show detail: Definitions (what get_definition matches, returns and misses)</summary>

`get_definition` reads a version's definition paragraphs from the official XML and returns every
one whose headword is the term you give, ignoring case and spacing only. Hyphens and macrons must
be as printed, an apostrophe must be the same character as printed, and there is no fuzzy
matching. It never picks one definition: which
applies depends on context. Each match gives:

- the provision it is in, with its `provision_id` and a dated `provision_permalink` to cite;
- the lead-in words, such as "In this Act, unless the context requires otherwise", and any
  qualifier after the headword, such as "in subpart EE (Depreciation)", as written;
- whether it is repealed, and its text;
- for a definition that points elsewhere ("is defined in section CE 7"), the pointer as written,
  with the IDs of the provisions these words link to. The pointer is not followed.

When nothing matches, it says so and suggests headwords that begin the same way. It also names
any paragraph that lists the term with others in its opening words without it being the headword. A result holds
at most 10 matches and 30,000 characters of text, with a note if either limit is reached.

Limits to know about: it does not detect local overrides (a provision that applies a definition
with changes), definitions inside operative provisions, or definitions in other Acts. Some
headwords are marked in the XML as one list, such as "associated, associated person, person
associated", and some paragraphs list further terms after the headword, such as "estate in
relation to land, interest in land, and similar terms": these match only as the marked headword,
and are named in a note instead. See [docs/api-notes.md](docs/api-notes.md) for what was
checked.

Lists of defined terms: `get_provision_text` with `include_defined_terms: true` also returns, on
the first page, the list of defined terms that the official XML attaches to the provision (the
website's "Defined in this Act"). Each term carries `definition_id`, the paragraph that holds its
definition (as `get_definition` gives it), and `provision_id`, the provision that holds it. Both
are null where the link does not lead to a definition in that version, and `definition_id` is
also null for a term defined in the body of a provision. The list is an interpretation aid as
published and may be incomplete: a term not listed can still be defined. Such lists are found
almost only in the Income Tax Act 2007. The first call that needs them on a version reads its
definitions once, as `get_definition` does, and the two tools share that read.

</details>

<details>
<summary>Show detail: Provision IDs and links (what the IDs are, what the tools return, and the limits)</summary>

The official XML gives elements an ID, such as `DLM1512304` or (for newer ones) `LMS268933`. In
the Acts this project checked (two documents of the Income Tax Act 2007 and one of the Secondary
Legislation Act 2021), every section, subpart and schedule had an ID, and all but one part. Other
kinds of legislation have not been checked. According to PCO, as recorded in
[docs/api-notes.md](docs/api-notes.md), a DLM ID is unique across the corpus and stable across
versions, newer IDs may start with LMS, and an element keeps the ID it was first given for its
whole lifetime, from version to version. The server returns these IDs and accepts them:

- `get_table_of_contents` gives each entry's `provision_id` (null where the entry has none).
- `get_provision_text` and `compare_versions` return, for the provision they read:
  - `provision_id`: its ID, or null if the XML gives it none.
  - `provision_permalink`: a dated link to the provision in exactly the version that was read.
    Use this one in citations.
  - `latest_url`: an address that, according to PCO, the legislation website redirects to the
    newest version that contains the provision. It is not tied to one dated version, so what it
    shows can change.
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

</details>

### Caching

Results are kept in memory for up to 24 hours, and provision text for up to 7 days, so a new
version or correction can take that long to show. You can ask for a refresh, change the times or
turn it off.

<details>
<summary>Show detail: Caching</summary>

The Legislation API is a live view: it changes through the day as the Parliamentary Counsel
Office (PCO) publishes legislation. To answer faster and make fewer requests against your daily
quota, the server keeps results in its own memory and reuses them:

| What is kept                                                                        | For up to (default) | Setting                           |
| ----------------------------------------------------------------------------------- | ------------------- | --------------------------------- |
| Search results, the list of versions of a work, and the record of one dated version | 24 hours            | `LEGISLATION_NZ_CACHE_HOURS`      |
| Provision text read from one dated version                                          | 7 days              | `LEGISLATION_NZ_CACHE_TEXT_HOURS` |

The cost is freshness. After PCO publishes a new version, the server can keep calling the old one
the latest for up to 24 hours (by default), and a correction to an existing version may not show
in its text for up to 7 days, unless a refresh is asked for.

This project's judgement is that any one Act changes rarely enough for results to be kept for
hours or days instead of being fetched again each time. Within those times the server answers
from memory without asking the API again. According to PCO, corrections to an existing version are
made regularly, and are usually minor fixes or updates to references (see
[docs/api-notes.md](docs/api-notes.md)).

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
- Having the cache on by default, the 24-hour and 7-day lifetimes, and one cache per self-hosted
  endpoint are this project's own choices, made by its owner on 18 December 2026. PCO has not
  commented on them: what it said about caching was in reply to an earlier proposal for a
  shorter-lived cache, off by default. That reply, and the question that is still open (whether
  different terms apply to the XML served from `www.legislation.govt.nz`, which this server reads
  provision text from), are recorded in [docs/api-notes.md](docs/api-notes.md).

</details>

### Configuration

All settings are environment variables, checked at start-up. The full list is in
[docs/self-hosting.md](docs/self-hosting.md#configuration).

<details>
<summary>Show detail: Configuration</summary>

The ones a local install may use:

| Variable                          | Default  | Meaning                                                                        |
| --------------------------------- | -------- | ------------------------------------------------------------------------------ |
| `LEGISLATION_NZ_API_KEY`          |          | Your key. Not needed if you ran `setup` or use the plugin or bundle.           |
| `LEGISLATION_NZ_API_KEY_FILE`     |          | Path to a file holding the key, in place of the variable above.                |
| `LEGISLATION_NZ_CACHE`            | `memory` | `off` asks the API every time.                                                 |
| `LEGISLATION_NZ_CACHE_HOURS`      | `24`     | Hours to keep search results, version lists and version records.               |
| `LEGISLATION_NZ_CACHE_TEXT_HOURS` | `168`    | Hours to keep provision text (`168` is 7 days).                                |
| `LEGISLATION_NZ_TIMEOUT_MS`       | `15000`  | Timeout for each Legislation API request.                                      |
| `LEGISLATION_NZ_LOG_LEVEL`        | `info`   | `debug`, `info`, `warn` or `error`. Logs go to stderr, with your key redacted. |

The full list, including the HTTP and OAuth settings, is in
[docs/self-hosting.md](docs/self-hosting.md#configuration).

</details>

### Remote endpoint

For clients that cannot start a local program: a hardened HTTP mode that requires OAuth 2.1 away
from `localhost`.

<details>
<summary>Show detail: Remote endpoint</summary>

Clients that cannot start a local program (ChatGPT on the web, Claude on the web, Grok) need a
remote HTTPS endpoint. The server has a hardened HTTP mode that only admits you, through your own
OAuth provider: away from `localhost` it requires OAuth 2.1, and without OAuth it refuses to start
on a non-loopback address. `nz-legislation-mcp http` with no OAuth settings listens on `127.0.0.1`
only, for a single user on their own computer. See [docs/self-hosting.md](docs/self-hosting.md)
for Docker Compose with Caddy, provider recipes (Auth0, Keycloak) and troubleshooting.

</details>

### Image verification

The container image is signed with Sigstore cosign. Verify the digest you will run, then pin it.

<details>
<summary>Show detail: Image verification</summary>

Release images are published, from 1.0.1 (1.0.2 has none: see [PUBLISHING.md](PUBLISHING.md)), to `ghcr.io/thatskiff33/nz-legislation-mcp` for
`linux/amd64` and `linux/arm64`, signed with Sigstore cosign (keyless), with an SBOM and build
provenance. Verify the signature of the digest you will run, with cosign 3.1.6 or later, then pin
that digest. A tag can later be moved; a digest cannot. Never use an unpinned `latest`.

The verification command, from [docs/self-hosting.md](docs/self-hosting.md#using-a-published-image),
which has the detail; change `1.1.0` to the release you want:

```sh
digest="$(docker buildx imagetools inspect ghcr.io/thatskiff33/nz-legislation-mcp:1.1.0 \
  --format '{{json .Manifest}}' | jq -r .digest)"
cosign verify "ghcr.io/thatskiff33/nz-legislation-mcp@$digest" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/thatskiff33/nz-legislation-mcp/.github/workflows/container.yml@refs/heads/main
```

The identity is this repository's `container.yml` workflow, run from `main` by the release
workflow. cosign 3.1.5 and earlier have a flaw in `cosign verify` itself
([GHSA-8984-84r5-8mvx](https://github.com/sigstore/cosign/security/advisories/GHSA-8984-84r5-8mvx),
fixed in 3.1.6). [docs/verify.md](docs/verify.md) has the result for 1.1.0, and how to pin the
digest.

</details>

### Bundle verification

Releases made after [#164](https://github.com/thatskiff33/nz-legislation-mcp/issues/164) (from 1.1.1) have these files next to
`nz-legislation-mcp.mcpb` and `SHA256SUMS`. Releases without them have a checksum only.

- `nz-legislation-mcp.mcpb.sigstore.json` and `SHA256SUMS.sigstore.json`: Sigstore signatures,
  made by this repository's release workflow (`release.yml`) running on `main`.
- `nz-legislation-mcp.intoto.jsonl`: SLSA build provenance for both files, signed the same way.
  The same attestation is also in GitHub's attestation store for this repository.

Check either one before you install the bundle. A check that fails means the file is not the one
the release workflow built: do not install it.

<details>
<summary>Show detail: Bundle verification</summary>

Change each `v1.1.1` to the release you downloaded. With cosign 3.1.6 or later:

```sh
gh release download v1.1.1 --repo thatskiff33/nz-legislation-mcp \
  --dir nz-legislation-mcp-v1.1.1 \
  --pattern 'nz-legislation-mcp.mcpb*' --pattern 'SHA256SUMS*' --pattern '*.intoto.jsonl'
cd nz-legislation-mcp-v1.1.1
cosign verify-blob nz-legislation-mcp.mcpb \
  --bundle nz-legislation-mcp.mcpb.sigstore.json \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/thatskiff33/nz-legislation-mcp/.github/workflows/release.yml@refs/heads/main
```

Or, with the GitHub CLI, check the build provenance (from GitHub's attestation store, or from the
attached file by adding `--bundle nz-legislation-mcp.intoto.jsonl`):

```sh
gh attestation verify nz-legislation-mcp.mcpb --repo thatskiff33/nz-legislation-mcp \
  --signer-workflow thatskiff33/nz-legislation-mcp/.github/workflows/release.yml \
  --source-ref refs/heads/main
```

`SHA256SUMS.sigstore.json` signs the checksum list the same way (`cosign verify-blob SHA256SUMS
--bundle SHA256SUMS.sigstore.json` with the same two flags). The identity is `release.yml` on
`main`, because the release workflow runs when the release pull request is merged to `main`, not
on the tag. A release without these files has no signature: check it against `SHA256SUMS` only
(`sha256sum --check --ignore-missing SHA256SUMS`).

</details>

### Tested clients

Checked by hand with version 1.0.1 on 7 and 8 November 2026
([results](https://github.com/thatskiff33/nz-legislation-mcp/issues/11)): Claude Code, Claude
Desktop, the ChatGPT desktop app and ChatGPT on the web.

<details>
<summary>Show detail: Tested clients</summary>

The local clients ran on Windows 11.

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

</details>

### Security details

Your key goes only to `api.legislation.govt.nz`, the tools are read-only, and each release waits
for the owner's approval.

<details>
<summary>Show detail: Security details</summary>

- Your key is only ever sent, as a request header, to `api.legislation.govt.nz`. It is never
  logged, put in a URL or returned to the AI client.
- The tools are read-only and only fetch from `api.legislation.govt.nz` and
  `www.legislation.govt.nz` (in remote mode the server also fetches your OAuth provider's
  discovery metadata and public signing keys).
- Releases: since 19 December 2026, publishing waits for the owner's approval of each release
  run. npm uses trusted publishing with provenance, and the container image is signed, with build
  provenance (see [Image verification](#image-verification)). Releases made after
  [#164](https://github.com/thatskiff33/nz-legislation-mcp/issues/164)
  (from 1.1.1) also sign the Claude Desktop bundle and `SHA256SUMS` with Sigstore
  (keyless), with SLSA build provenance (see [Bundle verification](#bundle-verification)).
  Releases without those files have a checksum only: the bundle's SHA-256 is listed in
  `SHA256SUMS` on the release. See [PUBLISHING.md](PUBLISHING.md)
  and [docs/threat-model.md](docs/threat-model.md).
- Verify your install: [docs/verify.md](docs/verify.md) shows how to check the npm package's
  signatures and provenance, the container image's signature, and the bundle against
  `SHA256SUMS`, with the results for 1.1.0, and the bundle signature checks for 1.1.1.
- Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

</details>

### Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/development.md](docs/development.md).
Maintainers: release steps are in [PUBLISHING.md](PUBLISHING.md).

---

## Licence

Licensed under Apache-2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE). Contributions are welcome
([CONTRIBUTING.md](CONTRIBUTING.md)), and security reports go through [SECURITY.md](SECURITY.md).

The legislation data comes from the New Zealand Legislation API and `www.legislation.govt.nz`,
operated by the Parliamentary Counsel Office. This is an unofficial client: it is not produced,
endorsed or supported by PCO or the New Zealand Government. The official source is
[legislation.govt.nz](https://www.legislation.govt.nz).
