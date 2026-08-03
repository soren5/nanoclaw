import { notifyAgent } from '../approvals/index.js';
import {
  createFeatureBranch,
  mergePullRequest,
  createPullRequest,
  getRepositoryMetadata,
  writeRepositoryFile,
} from '../../github-app-broker.js';
import type { Session } from '../../types.js';
export async function handleRepositoryAction(content: Record<string, unknown>, session: Session): Promise<void> {
  const op = String(content.action ?? '');
  const repository = String(content.repository ?? '');
  try {
    let result: unknown;
    if (op === 'repository.get_metadata') result = await getRepositoryMetadata(session.agent_group_id, repository);
    else if (op === 'repository.create_branch')
      result = await createFeatureBranch(
        session.agent_group_id,
        repository,
        String(content.branch),
        typeof content.base === 'string' ? content.base : 'main',
      );
    else if (op === 'repository.write_file') {
      await writeRepositoryFile(
        session.agent_group_id,
        repository,
        String(content.branch),
        String(content.path),
        String(content.content),
        String(content.message),
      );
      result = { ok: true };
    } else if (op === 'repository.create_pr')
      result = await createPullRequest(
        session.agent_group_id,
        repository,
        String(content.head),
        String(content.title),
        String(content.body),
        typeof content.base === 'string' ? content.base : 'main',
      );
    else if (op === 'repository.merge_pr')
      result = await mergePullRequest(session.agent_group_id, repository, Number(content.pull_number));
    else throw new Error('Unknown repository operation.');
    notifyAgent(session, `Repository result: ${JSON.stringify({ ok: true, operation: op, result })}`);
  } catch (error) {
    notifyAgent(
      session,
      `Repository result: ${JSON.stringify({ ok: false, operation: op, error: error instanceof Error ? error.message : String(error) })}`,
    );
  }
}
