import { registerProviderContainerConfig } from './provider-container-registry.js';

// LM Studio runs on the host. This is deliberately fixed rather than copied
// from group config, so an agent cannot turn a local-model provider into an
// arbitrary network client. No credential is required or passed to containers.
registerProviderContainerConfig('openai-compatible', () => ({
  env: {
    LOCAL_MODEL_BASE_URL: 'http://host.docker.internal:1234/v1',
    NO_PROXY: 'host.docker.internal,localhost,127.0.0.1',
  },
}));
