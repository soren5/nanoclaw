/** Owner-approved, host-materialized autonomous agent provisioning. */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { GROUPS_DIR } from '../../config.js';
import { wakeContainer } from '../../container-runner.js';
import { createAgentGroup, getAgentGroup, getAgentGroupByFolder } from '../../db/agent-groups.js';
import { updateContainerConfigScalars } from '../../db/container-configs.js';
import { getDb, hasTable } from '../../db/connection.js';
import { getSessionsByAgentGroup } from '../../db/sessions.js';
import { initGroupFilesystem } from '../../group-init.js';
import { resolveSession, writeSessionMessage } from '../../session-manager.js';
import {
  notifyAgent,
  registerApprovalHandler,
  registerApprovalResolvedHandler,
  requestApproval,
} from '../approvals/index.js';
import { getAgentTemplate, templateRevision } from './agent-templates.js';
import { findEffectiveGrant, issueRootGrant } from './capabilities.js';
import { createDestination, getDestinationByName, normalizeName } from './db/agent-destinations.js';
import { createRelation, getLiveRelation } from './relations.js';
import { writeDestinations } from './write-destinations.js';
import type { AgentGroup, Session } from '../../types.js';

const DISCORD = /^discord:([1-9][0-9]{4,24}):([1-9][0-9]{4,24})$/;
const ACTIONS = new Set(['activate-child', 'dispatch-child', 'list-agents', 'get-status', 'run-smoke-test']);
const MAX_OVERLAY = 8_000;
const MAX_NAME = 64;

type ProvisionRow = {
  request_id: string;
  parent_agent_group_id: string;
  project_id: string | null;
  template_id: string;
  template_revision: string;
  display_name: string;
  normalized_name: string;
  requested_actions_json: string;
  instruction_overlay: string;
  repository_id: string | null;
  channel_type: string | null;
  platform_id: string | null;
  channel_mode: string | null;
  state: 'pending' | 'approved' | 'rejected' | 'provisioned' | 'failed';
  owner_approval_id: string | null;
  provisioned_child_group_id: string | null;
  failure_category: string | null;
  projection_state: 'ready' | 'pending';
  created_at: string;
  resolved_at: string | null;
};

const now = () => new Date().toISOString();
const hash = (v: unknown) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');

function audit(requestId: string | null, caller: string, operation: string, outcome: string, request: unknown): void {
  getDb()
    .prepare(
      `INSERT INTO agent_provision_audit_events
       (created_at, request_id, caller_group_id, operation, outcome, request_hash)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(now(), requestId, caller, operation, outcome, hash(request));
}
function lifecycle(agentId: string, state: string, detail: Record<string, unknown> = {}): void {
  getDb()
    .prepare('INSERT INTO agent_lifecycle_events (created_at, agent_group_id, state, detail_json) VALUES (?, ?, ?, ?)')
    .run(now(), agentId, state, JSON.stringify(detail));
}
function answer(session: Session, payload: Record<string, unknown>): void {
  notifyAgent(session, `Provisioning result: ${JSON.stringify(payload)}`);
}
function validOverlay(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length <= MAX_OVERLAY &&
    !/\b(cli_scope|container\.json|additional_mounts|mcp_servers|packages_(apt|npm)|credential|docker|host shell)\b/i.test(
      v,
    )
  );
}
function row(id: string): ProvisionRow | undefined {
  return getDb().prepare('SELECT * FROM agent_provision_requests WHERE request_id=?').get(id) as
    | ProvisionRow
    | undefined;
}
function directChildName(parentId: string, name: string): boolean {
  return !!getDb()
    .prepare(
      `SELECT 1 FROM agent_provision_requests WHERE parent_agent_group_id=? AND normalized_name=? AND state IN ('pending','approved','provisioned')`,
    )
    .get(parentId, name);
}
function parentFolder(name: string): string {
  let folder = name;
  let suffix = 2;
  while (getAgentGroupByFolder(folder)) folder = `${name}-${suffix++}`;
  return folder;
}
function provisionedContract(agentGroupId: string): ProvisionRow | undefined {
  return getDb()
    .prepare("SELECT * FROM agent_provision_requests WHERE provisioned_child_group_id=? AND state='provisioned'")
    .get(agentGroupId) as ProvisionRow | undefined;
}
/** A provisioned parent may only request children within its frozen template ceiling. */
function parentCanProvision(parentId: string, requestedActions: string[]): boolean {
  const relation = getLiveRelation(parentId);
  // A root is owner-approved at every child request. It has no ambient
  // descendant capability, but may begin a bounded hierarchy.
  if (!relation) return true;
  const contract = provisionedContract(parentId);
  const template = contract && getAgentTemplate(contract.template_id);
  return (
    !!template &&
    relation.depth < template.maxDescendantDepth &&
    template.capabilityActions.includes('create-child') &&
    requestedActions.every((action) => template.capabilityActions.includes(action))
  );
}
function requestPayload(
  content: Record<string, unknown>,
  session: Session,
):
  | {
      projectId: string | null;
      templateId: string;
      displayName: string;
      normalizedName: string;
      actions: string[];
      overlay: string;
      repositoryId: string | null;
      channelType: string | null;
      platformId: string | null;
      channelMode: string | null;
    }
  | undefined {
  if (
    !Object.keys(content).every((key) =>
      [
        'action',
        'requestId',
        'template_id',
        'display_name',
        'requested_actions',
        'instruction_overlay',
        'project_id',
        'repository_id',
        'channel_binding',
      ].includes(key),
    )
  )
    return undefined;
  const templateId = typeof content.template_id === 'string' ? content.template_id : '';
  const displayName = typeof content.display_name === 'string' ? content.display_name.trim() : '';
  const normalizedName = normalizeName(displayName);
  const actions =
    Array.isArray(content.requested_actions) && content.requested_actions.every((x) => typeof x === 'string')
      ? [...new Set(content.requested_actions as string[])]
      : [];
  const overlay = content.instruction_overlay === undefined ? '' : content.instruction_overlay;
  const projectId = typeof content.project_id === 'string' ? content.project_id : null;
  const repositoryId = typeof content.repository_id === 'string' ? content.repository_id : null;
  const channel = content.channel_binding;
  const channelObject =
    channel && typeof channel === 'object' && !Array.isArray(channel)
      ? (channel as Record<string, unknown>)
      : undefined;
  const channelType = channelObject?.channel_type === 'discord' ? 'discord' : null;
  const platformId = channelType && typeof channelObject?.platform_id === 'string' ? channelObject.platform_id : null;
  const channelMode = typeof channelObject?.mode === 'string' ? channelObject.mode : null;
  const template = getAgentTemplate(templateId);
  const legalModes = template?.channelModes ?? [];
  const parentRelation = getLiveRelation(session.agent_group_id);
  if (
    !getAgentGroup(session.agent_group_id) ||
    !template ||
    !displayName ||
    displayName.length > MAX_NAME ||
    !normalizedName ||
    !validOverlay(overlay) ||
    !actions.every((action) => ACTIONS.has(action)) ||
    !parentCanProvision(session.agent_group_id, actions) ||
    (content.requested_actions !== undefined && !Array.isArray(content.requested_actions)) ||
    (channelObject &&
      !Object.keys(channelObject).every((key) => ['channel_type', 'platform_id', 'mode'].includes(key))) ||
    (channel !== undefined &&
      (!channelType ||
        !platformId ||
        !DISCORD.test(platformId) ||
        !channelMode ||
        !legalModes.includes(channelMode as never)))
  )
    return undefined;
  if (projectId && !getDb().prepare('SELECT 1 FROM projects WHERE project_id=? AND closed_at IS NULL').get(projectId))
    return undefined;
  if (projectId && parentRelation?.project_id && parentRelation.project_id !== projectId) return undefined;
  return {
    projectId,
    templateId,
    displayName,
    normalizedName,
    actions,
    overlay,
    repositoryId,
    channelType,
    platformId,
    channelMode,
  };
}

export async function requestAgentProvision(content: Record<string, unknown>, session: Session): Promise<void> {
  if (!hasTable(getDb(), 'agent_provision_requests'))
    return answer(session, { ok: false, error: 'Provisioning storage is not installed.' });
  const parsed = requestPayload(content, session);
  if (!parsed || directChildName(session.agent_group_id, parsed?.normalizedName ?? '')) {
    audit(null, session.agent_group_id, 'provision.request', 'denied', content);
    return answer(session, {
      ok: false,
      error: 'Provision request is invalid, broadened, or duplicates an active child name.',
    });
  }
  const requestId = `prov-${crypto.randomUUID()}`;
  const template = getAgentTemplate(parsed.templateId)!;
  const createdAt = now();
  getDb()
    .prepare(
      `INSERT INTO agent_provision_requests
     (request_id, parent_agent_group_id, project_id, template_id, template_revision, display_name, normalized_name, requested_actions_json, instruction_overlay, repository_id, channel_type, platform_id, channel_mode, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .run(
      requestId,
      session.agent_group_id,
      parsed.projectId,
      parsed.templateId,
      templateRevision(template),
      parsed.displayName,
      parsed.normalizedName,
      JSON.stringify(parsed.actions),
      parsed.overlay,
      parsed.repositoryId,
      parsed.channelType,
      parsed.platformId,
      parsed.channelMode,
      createdAt,
    );
  audit(requestId, session.agent_group_id, 'provision.request', 'held', content);
  try {
    await requestApproval({
      session,
      agentName: getAgentGroup(session.agent_group_id)!.name,
      action: 'agent_provision',
      payload: { request_id: requestId },
      title: `Provision agent: ${parsed.displayName}`,
      question: `Approve constrained ${parsed.templateId} child "${parsed.displayName}" for ${getAgentGroup(session.agent_group_id)!.name}?${parsed.platformId ? ` Bind ${parsed.channelMode} to ${parsed.platformId}.` : ''}`,
    });
  } catch (err) {
    getDb()
      .prepare(
        "UPDATE agent_provision_requests SET state='failed', failure_category='approval_delivery_failed', resolved_at=? WHERE request_id=? AND state='pending'",
      )
      .run(now(), requestId);
    audit(requestId, session.agent_group_id, 'provision.request', 'failed', {
      reason: err instanceof Error ? err.name : 'approval_delivery_error',
    });
    return answer(session, {
      ok: false,
      operation: 'provision.request',
      request_id: requestId,
      error: 'Owner approval could not be requested.',
    });
  }
  answer(session, {
    ok: true,
    operation: 'provision.request',
    request_id: requestId,
    status: 'pending_owner_approval',
  });
}

function materialize(request: ProvisionRow, session: Session, approvalId: string): string {
  const template = getAgentTemplate(request.template_id);
  if (!template || templateRevision(template) !== request.template_revision)
    throw new Error('Template is unavailable or changed since approval.');
  const parent = getAgentGroup(request.parent_agent_group_id);
  if (!parent) throw new Error('Provisioning parent no longer exists.');
  const folder = parentFolder(request.normalized_name);
  const groupId = `ag-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const createdAt = now();
  const group: AgentGroup = {
    id: groupId,
    name: request.display_name,
    folder,
    agent_provider: null,
    created_at: createdAt,
  };
  try {
    getDb().transaction(() => {
      createAgentGroup(group);
      // Filesystem initialization is deliberately inside the durable unit. If
      // it throws, the SQL transaction rolls back and the catch below removes
      // only the newly-created, deterministic group directory.
      initGroupFilesystem(group, {
        instructions: `${template.instructionBase}\n\n${request.instruction_overlay}`.trim(),
        provider: template.provider,
      });
      updateContainerConfigScalars(groupId, { model: template.allowedModels[0], cli_scope: 'disabled' });
      createRelation(parent.id, groupId, { projectId: request.project_id, provisionRequestId: request.request_id });
      createDestination({
        agent_group_id: parent.id,
        local_name: request.normalized_name,
        target_type: 'agent',
        target_id: groupId,
        created_at: createdAt,
      });
      createDestination({
        agent_group_id: groupId,
        local_name: 'parent',
        target_type: 'agent',
        target_id: parent.id,
        created_at: createdAt,
      });
      for (const action of JSON.parse(request.requested_actions_json) as string[]) {
        // The owner approval is the root authority; each operation is still
        // restricted to this exact direct child.
        issueRootGrant(
          parent.id,
          { resourceType: 'factory-relation', resourceId: groupId, action },
          `approval:${approvalId}`,
        );
      }
      getDb()
        .prepare(
          `UPDATE agent_provision_requests SET state='provisioned', owner_approval_id=?, provisioned_child_group_id=?, resolved_at=? WHERE request_id=? AND state='pending'`,
        )
        .run(approvalId, groupId, now(), request.request_id);
    })();
  } catch (err) {
    fs.rmSync(path.join(GROUPS_DIR, folder), { recursive: true, force: true });
    throw err;
  }
  lifecycle(groupId, 'provisioned', { template_id: template.id, request_id: request.request_id });
  const { session: childSession } = resolveSession(groupId, null, null, 'agent-shared');
  try {
    for (const parentSession of getSessionsByAgentGroup(parent.id)) writeDestinations(parent.id, parentSession.id);
    writeDestinations(groupId, childSession.id);
  } catch (err) {
    // The durable destination records are correct; spawn will retry the
    // projection. Expose the temporary state rather than silently claiming a
    // fully wired child.
    getDb()
      .prepare("UPDATE agent_provision_requests SET projection_state='pending' WHERE request_id=?")
      .run(request.request_id);
    audit(request.request_id, parent.id, 'provision.project_destinations', 'pending', {
      error: err instanceof Error ? err.name : 'projection_error',
    });
  }
  return groupId;
}

registerApprovalHandler('agent_provision', async ({ session, payload, approval }) => {
  const requestId = typeof payload.request_id === 'string' ? payload.request_id : '';
  const request = row(requestId);
  if (!request || request.parent_agent_group_id !== session.agent_group_id) return;
  if (request.state === 'provisioned') {
    return answer(session, {
      ok: true,
      operation: 'provision.materialize',
      request_id: requestId,
      agent_group_id: request.provisioned_child_group_id,
      status: 'provisioned',
    });
  }
  if (request.state !== 'pending') return;
  try {
    const childId = materialize(request, session, approval.approval_id);
    audit(requestId, session.agent_group_id, 'provision.materialize', 'allowed', payload);
    answer(session, {
      ok: true,
      operation: 'provision.materialize',
      request_id: requestId,
      agent_group_id: childId,
      status: 'provisioned',
    });
  } catch (err) {
    getDb()
      .prepare(
        `UPDATE agent_provision_requests SET state='failed', failure_category='materialization_failed', resolved_at=? WHERE request_id=?`,
      )
      .run(now(), requestId);
    audit(requestId, session.agent_group_id, 'provision.materialize', 'failed', payload);
    answer(session, {
      ok: false,
      operation: 'provision.materialize',
      request_id: requestId,
      error: err instanceof Error ? err.message : 'Materialization failed.',
    });
  }
});

registerApprovalResolvedHandler(({ approval, session, outcome }) => {
  if (approval.action !== 'agent_provision' || outcome !== 'reject') return;
  let payload: { request_id?: string } = {};
  try {
    payload = JSON.parse(approval.payload) as { request_id?: string };
  } catch {
    return;
  }
  if (!payload.request_id) return;
  getDb()
    .prepare(
      `UPDATE agent_provision_requests SET state='rejected', resolved_at=? WHERE request_id=? AND state='pending'`,
    )
    .run(now(), payload.request_id);
  audit(payload.request_id, session.agent_group_id, 'provision.request', 'rejected', payload);
});

export async function handleProvisionAction(content: Record<string, unknown>, session: Session): Promise<void> {
  if (content.action === 'provision.request') return requestAgentProvision(content, session);
  if (content.action === 'provision.activate') {
    const child = typeof content.child_agent_group_id === 'string' ? content.child_agent_group_id : '';
    const response = await activateProvisionedChild(session, child);
    return answer(session, { operation: 'provision.activate', child_agent_group_id: child, ...response });
  }
  if (content.action === 'provision.dispatch') {
    const child = typeof content.child_agent_group_id === 'string' ? content.child_agent_group_id : '';
    const task = typeof content.task === 'string' ? content.task : '';
    const response = await dispatchProvisionedChild(session, child, task);
    return answer(session, { operation: 'provision.dispatch', child_agent_group_id: child, ...response });
  }
  answer(session, { ok: false, error: 'Unknown provisioning operation.' });
}

export async function activateProvisionedChild(
  parent: Session,
  childId: string,
): Promise<{ ok: boolean; error?: string }> {
  const relation = getLiveRelation(childId);
  if (
    !relation ||
    relation.parent_agent_group_id !== parent.agent_group_id ||
    !findEffectiveGrant(parent.agent_group_id, {
      resourceType: 'factory-relation',
      resourceId: childId,
      action: 'activate-child',
    })
  )
    return { ok: false, error: 'Child activation is not authorized.' };
  const { session } = resolveSession(childId, null, null, 'agent-shared');
  lifecycle(childId, 'ready', { activated_by: parent.agent_group_id });
  await wakeContainer(session);
  return { ok: true };
}

export async function dispatchProvisionedChild(
  parent: Session,
  childId: string,
  task: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!task || task.length > 12_000) return { ok: false, error: 'Task is invalid.' };
  const relation = getLiveRelation(childId);
  if (
    !relation ||
    relation.parent_agent_group_id !== parent.agent_group_id ||
    !findEffectiveGrant(parent.agent_group_id, {
      resourceType: 'factory-relation',
      resourceId: childId,
      action: 'dispatch-child',
    })
  )
    return { ok: false, error: 'Child dispatch is not authorized.' };
  const { session } = resolveSession(childId, null, null, 'agent-shared');
  writeSessionMessage(childId, session.id, {
    id: `dispatch-${crypto.randomUUID()}`,
    kind: 'agent',
    timestamp: now(),
    content: task,
    trigger: 1,
    sourceSessionId: parent.id,
  });
  lifecycle(childId, 'running', { dispatched_by: parent.agent_group_id });
  await wakeContainer(session);
  return { ok: true };
}
