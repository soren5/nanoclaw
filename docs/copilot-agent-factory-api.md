# Copilot Agent Factory Host API

Copilot has a host-enforced MCP control surface rather than `cli_scope: global`.
Only the fixed Copilot group can call it. The host derives that identity from
the session and only accepts explicitly enrolled child agents.

Available operations: `factory_list_agents`, `factory_get_agent`,
`factory_create_local_agent`, `factory_update_instructions`, and
`factory_request_capability_change`.

New children use an approved local model and role template, have
`cli_scope=disabled`, and receive no mounts, packages, MCP servers,
credentials, Docker, GitHub, deployment, or configuration authority. The API
does not expose raw mount paths, credentials, transcripts, or unrelated group
configuration. Capability requests create an owner approval card only; an
approval never mutates access automatically.

The host records enrollment plus an append-only, request-hashed audit event
for allowed, denied, and held factory operations. Existing specialists must be
enrolled explicitly by the owner, never inferred from a name or directory:

```sh
ncl groups factory enroll --id <agent-group-id> --template <requirements|benchmarker|librarian>
```
