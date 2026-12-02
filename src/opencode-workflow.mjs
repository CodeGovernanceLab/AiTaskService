// Cloudflare Workflows entrypoint wrapping the pure OpenCode Go task runner.
import {WorkflowEntrypoint} from 'cloudflare:workers';
import {runOpenCodeWorkflowTask} from './opencode-workflow-core.mjs';

export {runOpenCodeWorkflowTask};

export class OpenCodeTaskWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    return await runOpenCodeWorkflowTask(this.env, event.payload, step);
  }
}
