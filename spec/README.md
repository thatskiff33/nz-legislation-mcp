# API specification snapshot

`legislation-api-v0.openapi.json` is the OpenAPI 3.0.1 specification for the NZ Legislation API (v0), extracted on 2 November 2026 from the specification embedded in <https://api.legislation.govt.nz/docs/> (the page's "Download" link is generated in the browser and has no fixed URL). Keys are sorted (`jq -S`) for stable diffs.

It is used to:

- check that `src/domain/vocabulary.ts` matches every enum in the spec (unit test), and
- detect upstream changes: when the snapshot is deliberately refreshed, its diff shows what PCO changed. There is no scheduled contract job yet.

Do not edit it by hand. Refresh it only as a deliberate change, with a note in `docs/api-notes.md`.

## Snapshot of the MCP lists

`mcp-lists.json` is what this server lists for a client: the full results of `tools/list`, `resources/list`, `resources/templates/list` and `prompts/list`, as the official MCP client receives them with its default settings. Every client reads these, and the tool input and output schemas in them are JSON Schemas that the SDK writes from this project's zod schemas, so the file shows a change in either.

- `protocolVersion` is the protocol revision the client negotiated (`2025-11-25`). A client on revision `2026-07-28` gets the same lists with extra result metadata beside them, which includes the server version; a test checks that the lists are the same, and the metadata is not in the file.
- It is the official client's parsed view of the lists, not the bytes the server sent. The client keeps keys it does not know inside `inputSchema` and `outputSchema`, but drops them on a tool, its annotations, a resource template, a prompt or a prompt argument, so a field that a newer server SDK put there would not show in the file until the test client knows it.
- Keys are in the order the client returns them, so a client update can reorder them without any change on the wire; the remedy is to run `pnpm generate` and read the diff. The file is kept as `JSON.stringify` writes it (it is in `.prettierignore`).
- It does not depend on the package version (a test lists again with another version and compares), so a release does not change it.

Do not edit it by hand. `test/generated.test.ts` fails when it differs from the server; run `pnpm generate` to rewrite it, and check that the diff is the change you meant to make.
