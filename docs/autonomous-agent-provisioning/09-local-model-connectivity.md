# Spec: local-model connectivity

## Goal

Make local OpenAI-compatible templates reliably testable from NanoClaw
containers, without exposing arbitrary network access.

## Host-owned endpoint contract

The host configures one fixed endpoint per runtime profile, for example
`http://host.docker.internal:1234/v1`. Containers receive no arbitrary base URL
field. A host health probe validates reachability, `/models`, and one bounded
completion before a local-model child becomes ready.

The host stores only endpoint profile ID, reachable boolean, approved-model
availability, checked timestamp, and a failure category—never raw traffic or
credentials.

## Runtime behavior

- Provisioning fails closed if the model is unavailable or unhealthy.
- Existing local children become `failed` after bounded retries; status and
  smoke-test APIs expose the failure.
- Only the host changes endpoint profile, model installation, or network
  routing. Agents may request but cannot apply a change.

## Goal-mode implementation boundary

Implement the probe on the host and separately from an agent container. The
container-side probe proves the actual runtime route, while the host probe
proves endpoint health; both must pass for a local template to become ready.
Use a fixed endpoint-profile allowlist and a fixed short health-test request.
Do not expose the URL, arbitrary headers, model downloads, or network tooling
to agents.

The initial implementation targets the existing LM Studio endpoint at
`http://host.docker.internal:1234/v1`; failure should report whether the
container bridge, endpoint, model inventory, or completion probe failed.

## Required verification

- Healthy and unavailable endpoint cases, missing model, invalid response, and
  container-only connectivity failure.
- Provisioning fails closed and leaves no active local child when health fails.
- A healthy local template runs its fixed smoke fixture successfully.

## Acceptance criteria

- “Unable to connect” becomes a deterministic endpoint-health failure.
- A container cannot redirect inference to a different host or port.
- A passing health check precedes every local-template smoke test.
