/** Narrow request-only MCP surface for the host-enforced Copilot factory. */
import { writeMessageOut } from '../db/messages-out.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

function emit(action: string, args: Record<string, unknown>) {
  const requestId = `factory-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeMessageOut({ id: requestId, kind: 'system', content: JSON.stringify({ action, requestId, ...args }) });
  return { content: [{ type: 'text' as const, text: `Factory request submitted (${requestId}). A host-verified result will follow.` }] };
}
const str = { type: 'string' as const };
export const factoryTools: McpToolDefinition[] = [
  { tool: { name: 'factory_list_agents', description: 'List Copilot factory-managed agents. Read-only.', inputSchema: { type: 'object', properties: {} } }, handler: () => emit('factory.list_agents', {}) },
  { tool: { name: 'factory_get_agent', description: 'Read one factory-managed agent.', inputSchema: { type: 'object', properties: { agent_group_id: str }, required: ['agent_group_id'] } }, handler: (a) => emit('factory.get_agent', { agent_group_id: a.agent_group_id }) },
  { tool: { name: 'factory_create_local_agent', description: 'Create a confined local-model specialist from an approved template.', inputSchema: { type: 'object', properties: { name: str, role: { ...str, enum: ['researcher','reviewer','classifier','formatter'] }, model: { ...str, enum: ['google/gemma-4-12b-qat','qwen/qwen3.6-27b'] }, instructions_patch: str }, required: ['name','role','model'] } }, handler: (a) => emit('factory.create_local_agent', a) },
  { tool: { name: 'factory_update_instructions', description: 'Update only a managed agent instruction overlay using its current revision.', inputSchema: { type: 'object', properties: { agent_group_id: str, expected_revision: str, instructions_patch: str }, required: ['agent_group_id','expected_revision','instructions_patch'] } }, handler: (a) => emit('factory.update_instructions', a) },
  { tool: { name: 'factory_request_capability_change', description: 'Request owner approval for a capability; this never applies it.', inputSchema: { type: 'object', properties: { agent_group_id: str, category: str, reason: str, target: str }, required: ['agent_group_id','category','reason','target'] } }, handler: (a) => emit('factory.request_capability_change', a) },
  { tool: { name: 'factory_wire_agent_channel', description: 'Wire an explicitly granted managed descendant to one Discord server channel. The host fixes the routing policy.', inputSchema: { type: 'object', properties: { agent_group_id: str, channel_type: { ...str, enum: ['discord'] }, platform_id: str }, required: ['agent_group_id','channel_type','platform_id'] } }, handler: (a) => emit('factory.wire_agent_channel', a) },
  { tool: { name: 'factory_list_channel_wirings', description: 'List channel wirings for managed descendants that the host permits you to inspect.', inputSchema: { type: 'object', properties: { agent_group_id: str } } }, handler: (a) => emit('factory.list_channel_wirings', a) },
  { tool: { name: 'factory_unwire_agent_channel', description: 'Remove only one exact host-owned managed-agent Discord wiring.', inputSchema: { type: 'object', properties: { agent_group_id: str, channel_type: { ...str, enum: ['discord'] }, platform_id: str }, required: ['agent_group_id','channel_type','platform_id'] } }, handler: (a) => emit('factory.unwire_agent_channel', a) },
  { tool: { name: 'factory_dispatch_child', description: 'Dispatch bounded work to an explicitly authorized existing child.', inputSchema: { type: 'object', properties: { child_agent_group_id: str, task: str }, required: ['child_agent_group_id','task'] } }, handler: (a) => emit('factory.dispatch_child', a) },
];
registerTools(factoryTools);
