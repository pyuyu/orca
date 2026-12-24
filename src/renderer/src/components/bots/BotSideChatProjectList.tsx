import { useEffect, useState, useSyncExternalStore } from 'react'
import { Folder } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import type { Bot } from '../../../../shared/bot-types'
import type { BotProjectTarget } from '../../../../shared/rpc-contract/bots-params'
import { readBots, subscribeToBotChanges } from '@/lib/bot-catalog-snapshot'
import { readBotGroups, subscribeToBotGroupChanges } from '@/lib/bot-group-catalog-snapshot'
import { getRepoExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { getIndexedRepoMap, getIndexedReposById } from '@/store/repos/repository-catalog-index'
import { ThreadDestinationList } from '@/components/sidebar/threads/ThreadDestinationPicker'
import { useThreadBotFilter } from '@/components/sidebar/threads/use-thread-bot-filter'
import { CommandItem } from '@/components/ui/command'
import {
  getProjectHostIds,
  projectContextRepos
} from '../../../../shared/project/catalog/project-compatibility-host-merge'

export type Choice = { label: string } & (
  | { target: BotProjectTarget }
  | { path: string; token: string; kind: string }
)

// 仅在搜索页订阅工作区索引，继续使用原有跨平台路径搜索和 Bot 排除规则。
export function ProjectList({
  bot,
  label,
  fallback,
  none,
  choose,
  select,
  back
}: {
  bot: Bot
  label: string
  fallback: string
  none: string
  choose?: () => void
  select: (choice?: Choice) => void
  back: () => void
}) {
  const t = useTranslate()
  const repos = useAppStoreKey('repos'),
    projects = useAppStoreKey('projects'),
    setups = useAppStoreKey('projectHostSetups')
  const worktreesByRepo = useAppStoreKey('worktreesByRepo'),
    folderWorkspaces = useAppStoreKey('folderWorkspaces'),
    projectGroups = useAppStoreKey('projectGroups')
  const bots = useSyncExternalStore(subscribeToBotChanges, readBots)
  const groups = useSyncExternalStore(subscribeToBotGroupChanges, readBotGroups)
  const isBot = useThreadBotFilter(bots, groups)
  const [query, setQuery] = useState('')
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return
      }
      event.stopImmediatePropagation()
      if (event.isComposing || event.keyCode === 229) {
        return
      }
      event.preventDefault()
      if (query) {
        setQuery('')
      } else {
        back()
      }
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [query, back])
  const inherit = t('bots.sideChatProject.default', 'Default')
  const repoMap = getIndexedRepoMap(repos)
  const items = (
    <>
      <CommandItem value="default" keywords={[inherit, fallback]} onSelect={() => select()}>
        <span className="min-w-0 truncate">
          {inherit} · {fallback}
        </span>
      </CommandItem>
      <CommandItem
        value="none"
        keywords={[none]}
        onSelect={() => select({ label: none, target: { kind: 'none' } })}
      >
        {none}
      </CommandItem>
      {projects
        .filter((project) => getProjectHostIds(project, setups, repos).has(bot.hostId))
        .map((project) => {
          const local = setups.filter(
            (row) => row.projectId === project.id && row.hostId === bot.hostId
          )
          const ready = !!projectContextRepos(project, bot.hostId, setups, (id) =>
            getIndexedReposById(repos, id).find(
              (repo) => getRepoExecutionHostId(repo) === bot.hostId
            )
          )
          return (
            <CommandItem
              disabled={!ready}
              key={project.id}
              value={`project:${project.id}`}
              keywords={[project.displayName, ...local.map((row) => row.path)]}
              onSelect={() =>
                select({
                  label: project.displayName,
                  target: { kind: 'project', projectId: project.id }
                })
              }
            >
              <Folder className="size-4" />
              <span className="truncate">{project.displayName}</span>
              {!ready && (
                <span className="ml-auto shrink-0 text-muted-foreground">
                  {t('bots.sideChatProject.notReady', 'Not ready')}
                </span>
              )}
            </CommandItem>
          )
        })}
    </>
  )
  return (
    <div onKeyDown={(event) => event.stopPropagation()}>
      <ThreadDestinationList
        store={{
          repos,
          repoMap,
          worktreesByRepo,
          folderWorkspaces,
          projectGroups
        }}
        label={label}
        isBot={isBot}
        select={() => {}}
        chooseFolder={choose}
        context={{
          host: bot.hostId,
          items,
          query,
          setQuery,
          select: (row, name) =>
            select({
              label: name,
              target: { kind: 'workspace', workspaceId: row.id, instanceId: row.instanceId }
            })
        }}
      />
    </div>
  )
}
