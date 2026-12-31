import type { AgentTool } from '@earendil-works/pi-agent-core';
import { buildConnectorToolsForUser } from '../connectors.js';
import { buildPluginWorkspaceTools } from '../plugins.js';
import { buildTeloChiefTools } from '../telo-chief-tools.js';
import { fileToolsModule } from './file-tools.js';
import { interactionToolsModule } from './interaction-tools.js';
import { knowledgeToolsModule } from './knowledge-tools.js';
import { microcourseToolsModule } from './microcourse-tools.js';
import { officeToolsModule } from './office-tools.js';
import { mergeUniqueTools, type WorkspaceToolContext, type WorkspaceToolModule } from './types.js';
import { webToolsModule } from './web-tools.js';

export * from './types.js';

const BUILTIN_GLOBAL_MODULES: WorkspaceToolModule[] = [
  knowledgeToolsModule,
  interactionToolsModule
];

const BUILTIN_PROJECT_MODULES: WorkspaceToolModule[] = [
  fileToolsModule,
  officeToolsModule,
  microcourseToolsModule,
  webToolsModule
];

const customToolModules: WorkspaceToolModule[] = [];

/**
 * Pluggable extension point for future campus domains (e.g. RuoYi Academic Affairs,
 * Course Studio, Knowledge Tree) without modifying pi-runtime.ts core loop.
 */
export function registerWorkspaceToolModule(mod: WorkspaceToolModule): () => void {
  const idx = customToolModules.findIndex((m) => m.name === mod.name);
  if (idx >= 0) {
    customToolModules[idx] = mod;
  } else {
    customToolModules.push(mod);
  }
  return () => {
    const i = customToolModules.findIndex((m) => m.name === mod.name);
    if (i >= 0) customToolModules.splice(i, 1);
  };
}

export function listRegisteredWorkspaceToolModules(): string[] {
  return [
    ...BUILTIN_GLOBAL_MODULES.map((m) => m.name),
    ...BUILTIN_PROJECT_MODULES.map((m) => m.name),
    ...customToolModules.map((m) => m.name)
  ];
}

export function buildAllWorkspaceTools(
  baseCtx: Omit<WorkspaceToolContext, 'pluginToolNames'>
): AgentTool<any>[] {
  const { appDb, user, sessionId, sourceType, sourceTitle, projectId, emit, bot, delegateDepth, guard, allowTool } =
    baseCtx;

  const pluginTools = buildPluginWorkspaceTools(appDb, user, projectId, emit).filter(
    (t) => !bot || bot.roleType === 'coordinator' || allowTool(t.name)
  );
  const pluginToolNames = new Set(pluginTools.map((t) => t.name));
  const ctx: WorkspaceToolContext = { ...baseCtx, pluginToolNames };

  const tools: AgentTool<any>[] = [];
  for (const mod of BUILTIN_GLOBAL_MODULES) {
    tools.push(...mod.build(ctx));
  }

  const chiefTools = buildTeloChiefTools({
    appDb,
    user,
    sessionId,
    sourceType,
    sourceTitle,
    defaultProjectId: projectId,
    emit,
    guard,
    activeBot: bot || null,
    allowTool: (toolName) => {
      if (!bot) return false;
      if (toolName === 'search_personal_memory') {
        return bot.roleType === 'coordinator' || bot.toolIds.includes(toolName);
      }
      if (delegateDepth > 0) return false;
      if (bot.roleType === 'coordinator') return true;
      return bot.toolIds.includes(toolName);
    }
  });
  tools.push(...chiefTools);

  const connectorTools = buildConnectorToolsForUser(appDb, user.tenantId, user.id, bot?.mcpPolicy);

  if (!projectId) {
    const customGlobal = customToolModules.flatMap((m) => m.build(ctx));
    return mergeUniqueTools([...tools, ...customGlobal, ...pluginTools, ...connectorTools]);
  }

  for (const mod of BUILTIN_PROJECT_MODULES) {
    tools.push(...mod.build(ctx));
  }
  for (const mod of customToolModules) {
    tools.push(...mod.build(ctx));
  }

  return mergeUniqueTools([...tools, ...pluginTools, ...connectorTools]);
}
