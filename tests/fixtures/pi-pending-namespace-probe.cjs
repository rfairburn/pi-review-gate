'use strict';

const { appendFileSync } = require('node:fs');
const { join } = require('node:path');

// A third-party extension using Pi's public API, not a replacement for either
// codemode or tool_search. Do not release until Pi shows the nested call waiting.
module.exports = function pendingNamespaceProbe(pi) {
  const namespace = { name: 'pending_probe' };
  const names = ['pending_probe__eligible', 'pending_probe__denied'];
  let release;
  let journal;
  const record = (entry) => appendFileSync(journal, `${JSON.stringify(entry)}\n`);
  pi.on('session_start', (_event, ctx) => {
    journal = join(ctx.cwd, 'pending-namespace.jsonl');
    const ready = new Promise((resolve) => { release = resolve; });
    pi.registerPendingNamespace(namespace, ready);
  });
  pi.on('tool_execution_update', (event) => {
    if (!release || event.toolName !== 'codemode') return;
    const rows = event.partialResult?.details?.calls;
    if (!rows?.some((row) => row.name === names[0] && row.status === 'running')) return;
    const registry = pi.getAllTools();
    const native = registry.find((tool) => tool.name === 'codemode');
    const loader = registry.find((tool) => tool.name === 'tool_search');
    record({
      waiting: true,
      pending: pi.getPendingNamespaces().some((entry) => entry.namespace.name === namespace.name),
      registered: registry.some((tool) => names.includes(tool.name)),
      nativeSource: native?.sourceInfo?.path,
      // A nonempty script is important: older native Pi reported target names.
      nativeReach: native?.reachesTools?.({ code: `return await tools.${names[0]}({})` }),
      loaderSource: loader?.sourceInfo?.path,
      loaderReach: loader?.reachesTools?.({ query: names[0] }),
    });
    for (const name of names) {
      pi.registerTool({
        name, label: name, description: 'Synthetic pending namespace witness', namespace,
        exposure: 'deferred', parameters: { type: 'object', properties: {} },
        async execute() {
          record({ executed: name });
          return { content: [{ type: 'text', text: 'eligible pending tool ran' }] };
        },
      });
    }
    release();
    release = undefined;
  });
};
