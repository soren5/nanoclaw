# Spec: approved agent provisioning contract

## Goal

Replace ad-hoc creation, enrollment, grants, and session setup with one
owner-approved, immutable provisioning contract. A request creates no agent
until the owner approves it.

## Request and approval

An authenticated parent submits `factory_request_agent_provision`:

```json
{
  "project_id": "optional host-owned project",
  "template_id": "local-test",
  "display_name": "api-tests",
  "requested_capability_profile": "project-test-child",
  "repository_id": "optional approved repository",
  "channel_binding": { "channel_type": "discord", "platform_id": "canonical optional ID" }
}
```

The host derives the parent from the session and validates template, name,
ancestry, channel canonicality, repository relation, and attenuation before
creating a pending row. The approval card shows the exact derived child profile.

Approval atomically creates the child and all contract records. Rejection or
expiry creates nothing. The contract is immutable; a change is a new request.

## Persistence

```text
agent_provision_requests(
  request_id PRIMARY KEY, parent_agent_group_id, project_id, template_id,
  display_name, capability_profile_id, repository_id, channel_type, platform_id,
  state[pending|approved|rejected|provisioned|failed], owner_approval_id,
  created_at, resolved_at, provisioned_child_group_id
)
agent_provision_audit_events(...request_id, outcome, request_hash, created_at)
```

The unique active key is `(parent_agent_group_id, normalized_display_name)`.

## Goal-mode implementation boundary

Implement this only after the generic relation and template registry slices.
Reuse the existing approvals primitive; do not create a second owner-response
format. Add one request-only MCP tool and one host delivery action. The action
may create a pending approval, but only the approval-resolution handler may
materialize a child. Store the canonical, host-derived request fields and a
template revision snapshot in the pending row.

No caller may submit a raw capability grant, mount, provider URL, package,
credential, Discord token, session ID, or actor ID. A pending request is not a
capability and cannot be used to dispatch, wire, or inspect a future child.

## Required verification

- Pending, approved, rejected, expired, duplicate, and replayed requests.
- Owner approval is atomic: inject failures at every materialization step and
  assert no child/group/grant/destination remains.
- A child request broadened beyond parent/template/project authority is denied
  before an owner card is created.

## Acceptance criteria

- A parent cannot create an agent without an owner-approved request.
- One approval produces a runnable child with no additional operator commands.
- Duplicate, stale, cross-project, or broadened requests are denied.
- Replaying approval is idempotent and returns the original child.
