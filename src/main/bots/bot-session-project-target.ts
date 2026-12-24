import { createHash } from 'node:crypto'
import type { BotProjectTarget } from '../../shared/rpc-contract/bots-params'
import { fenceQuotedText } from '../../shared/quoted-text-fence'
import { lineageInstanceIdOfRow } from '../../shared/worktree/lineage/lineage-row-identity'
import { projectContextRepos } from '../../shared/project/catalog/project-compatibility-host-merge'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { identifyThreadDirectory } from '../runtime/agent-session/launch/thread-directory'
import { readBoundedProjectInstructions } from './bot-project-session-context'
import {
  localThreadPath,
  resolveThreadFolderEntry,
  threadFolderSnapshot
} from '../ipc/repos/thread-folder-catalog'

// 目录和指令只由执行宿主推导，客户端不能提供路径和指令内容。
export async function resolveProjectContext(runtime: OrcaRuntimeService, target: BotProjectTarget) {
  if (target.kind === 'none') {
    return { digest: 'none', instructions: '', resolvedProject: undefined }
  }
  const store = runtime.requireStore()
  const { Store } = await import('../persistence/loading-store/store')
  if (!(store instanceof Store)) {
    throw new Error('bot_project_catalog_unavailable')
  }
  const groups = runtime
    .getOrchestrationDb()
    .listBotGroups(true)
    .map((group) => group.folderWorkspaceId)
  const snapshot = threadFolderSnapshot(store, groups)
  let project = target.projectId
    ? store.getProjects().find((item) => item.id === target.projectId)
    : undefined
  if (target.projectId && !project) {
    throw new Error('bot_project_unavailable')
  }
  const setups = store.getProjectHostSetups().filter((item) => item.projectId === target.projectId)
  const ids = new Set(
    [
      ...(project?.members ?? []).map((member) => member.repoId),
      ...(project?.sourceRepoIds ?? []),
      ...setups.filter((row) => row.hostId === 'local').map((row) => row.repoId)
    ].filter((id): id is string => !!id)
  )
  const paths: string[] = []
  let instance: string | undefined
  if (target.kind === 'workspace') {
    const { executionHostId, worktree } = await runtime.resolveRuntimeFileTarget(
      `id:${target.workspaceId}`
    )
    instance = lineageInstanceIdOfRow(worktree)
    if (
      executionHostId !== 'local' ||
      worktree.id !== target.workspaceId ||
      (target.instanceId && target.instanceId !== instance) ||
      (project && !ids.has(worktree.repoId))
    ) {
      throw new Error('bot_workspace_changed')
    }
    const associations = store
      .getProjectHostSetups()
      .filter((row) => row.hostId === 'local' && row.repoId === worktree.repoId)
    const linked = new Set(associations.map((row) => row.projectId))
    if (!project && linked.size > 1) {
      throw new Error('bot_project_ambiguous')
    }
    if (!project && linked.size === 1) {
      project = store.getProjects().find((item) => linked.has(item.id))
    }
    if (
      (project || linked.size) &&
      !associations.some((row) => row.projectId === project?.id && row.setupState === 'ready')
    ) {
      throw new Error('bot_project_unavailable')
    }
    paths.push(worktree.taskFolderRoot ?? worktree.path)
  } else {
    const repos =
      project && projectContextRepos(project, 'local', setups, (id) => store.getRepo(id))
    if (!repos) {
      throw new Error('bot_project_unavailable')
    }
    paths.push(...repos.map((repo) => repo.path))
  }
  if (!paths.length) {
    throw new Error('bot_project_unavailable')
  }
  const directories: Awaited<ReturnType<typeof identifyThreadDirectory>>[] = []
  for (const path of paths) {
    if (!localThreadPath(path)) {
      throw new Error('bot_project_unavailable')
    }
    const directory = await identifyThreadDirectory(path)
    const row = await resolveThreadFolderEntry(snapshot.rows, directory.real)
    if (
      !row ||
      (target.kind === 'workspace'
        ? row.workspaceId !== target.workspaceId
        : !row.repoId || !ids.has(row.repoId))
    ) {
      throw new Error('bot_workspace_changed')
    }
    directories.push(directory)
  }
  const file = project?.config?.instructionsPath?.trim()
  const content = file ? await readBoundedProjectInstructions(directories[0].real, file) : null
  if (file && !content) {
    throw new Error('bot_project_instructions_unavailable')
  }
  const instructions = [
    '## Project context for this conversation',
    'Use the following host-verified directories as guidance. Your Home and tool settings are unchanged.',
    fenceQuotedText(
      [project?.displayName, ...directories.map((item) => item.real)].filter(Boolean).join('\n')
    ),
    content ? fenceQuotedText(content) : ''
  ].join('\n')
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        target,
        instance,
        project?.id,
        project?.createdAt,
        project?.members,
        file,
        directories,
        instructions
      ])
    )
    .digest('hex')
  return { digest, instructions, resolvedProject: project?.id }
}
