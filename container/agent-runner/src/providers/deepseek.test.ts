/**
 * Container-side tests for the native deepseek provider.
 *
 * Guards the barrel registration AND the provider behavior: the deterministic
 * model allowlist is host-owned, so a group config pointing at a non-approved
 * model must fail at construction. The provider speaks OpenAI-compatible chat
 * completions against the fixed endpoint injected by the host.
 */
import { describe, expect, it } from 'bun:test';

import { DeepSeekProvider } from './deepseek.js';
import { listProviderNames } from './provider-registry.js';
import './index.js';

describe('deepseek provider', () => {
  it('registers via the container provider barrel', () => {
    expect(listProviderNames()).toContain('deepseek');
  });

  it('accepts only the approved model allowlist', () => {
    expect(() => new DeepSeekProvider({ model: 'deepseek-v4-flash' })).not.toThrow();
    expect(() => new DeepSeekProvider({ model: 'deepseek-chat' })).toThrow(/not approved/);
    expect(() => new DeepSeekProvider({ model: '' })).toThrow(/not approved/);
  });

  it('defaults to the approved model when none is supplied', () => {
    const provider = new DeepSeekProvider();
    const query = provider.query({ prompt: 'hello', cwd: '/tmp', continuation: 'deepseek-test' });
    query.end();
    expect(query.events).toBeDefined();
  });

  it('does not advertise native slash commands', () => {
    expect(new DeepSeekProvider().supportsNativeSlashCommands).toBe(false);
  });
});
