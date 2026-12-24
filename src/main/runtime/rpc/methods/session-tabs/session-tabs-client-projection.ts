import { visibleProject, projectAddress } from '../../../../bots/bot-session-project-access'
import type { RuntimeMobileSessionTabsResult } from '../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import { projectAgentSessionTabsSnapshot } from '../../../../../shared/remote-runtime/session-graph/agent-session-tabs-projection'
import type { MobileSessionTabSubscription } from '../../../construction/runtime-identity-state'
import { projectSessionTabAgentStatus } from './session-tab-agent-status-projection'
import {
  projectSessionTabBrowserPlacements,
  type ClientHostedPageHosts
} from './session-tab-browser-placement-projection'
import { projectSessionTabFileHosts } from '../../../../../shared/remote-runtime/session-graph/session-tab-file-host-projection'
import { BROWSER_CLIENT_PAGE_ROWS_CLIENT_CAPABILITY } from '../../../../../shared/browser/runtime/browser-runtime-capabilities'

function narrowSnapshotToAgentSessions(
  snapshot: RuntimeMobileSessionTabsResult
): RuntimeMobileSessionTabsResult {
  const {
    retiredTerminalSurfaces: _retiredTerminals,
    clientHostedPagesUnreconciled: _unreconciledPages,
    ...projected
  } = projectAgentSessionTabsSnapshot(snapshot)
  return projected
}

export function projectSessionTabsForClient(
  snapshot: RuntimeMobileSessionTabsResult,
  clientKind: 'mobile' | 'runtime' | undefined,
  clientCapabilities: Parameters<typeof projectSessionTabAgentStatus>[2],
  hosts: ClientHostedPageHosts,
  /** Another person's list: each of their pages is shown where it renders, never the page itself,
   *  since it is on their computer. No client asked for `person` before this read did. */
  watched = false,
  privateReader: string | null = null
): RuntimeMobileSessionTabsResult {
  const visible = snapshot.tabs.filter(
    (tab) =>
      tab.type !== 'agent-session' ||
      (visibleProject(tab.sessionId, !watched && clientKind === 'runtime' && privateReader) &&
        !projectAddress(tab.replacesSessionId))
  )
  if (visible.length !== snapshot.tabs.length) {
    const ids = new Set(visible.map((tab) => tab.id))
    const groups = snapshot.tabGroups
      ?.map((group) => ({
        ...group,
        tabOrder: group.tabOrder.filter((id) => ids.has(id)),
        recentTabIds: group.recentTabIds?.filter((id) => ids.has(id)),
        activeTabId: group.activeTabId && ids.has(group.activeTabId) ? group.activeTabId : null
      }))
      .filter((group) => group.tabOrder.length)
    const active = !!snapshot.activeTabId && ids.has(snapshot.activeTabId)
    snapshot = {
      ...snapshot,
      tabs: visible,
      tabGroups: groups,
      activeTabId: active ? snapshot.activeTabId : null,
      activeTabType: active ? snapshot.activeTabType : null,
      activeGroupId: active ? snapshot.activeGroupId : null,
      tabGroupLayout: undefined,
      agentSenderAssociations: undefined,
      navigationIntent: undefined,
      initialSurfaceLaunch: undefined
    }
  }
  if (watched && !clientCapabilities?.includes(BROWSER_CLIENT_PAGE_ROWS_CLIENT_CAPABILITY)) {
    clientCapabilities = [...(clientCapabilities ?? []), BROWSER_CLIENT_PAGE_ROWS_CLIENT_CAPABILITY]
  }
  return projectSessionTabBrowserPlacements(
    projectSessionTabFileHosts(
      projectSessionTabAgentStatus(snapshot, clientKind, clientCapabilities),
      clientKind
    ),
    clientCapabilities,
    hosts
  )
}

/** Desktops show chat status from the status feed, never from tabs[].chatStatus; its freshness
 *  stamps alone would turn version-only frames into full desktop reconciles. Phones keep it.
 *  Chat-scoped streams also drop non-chat tabs before projection and delta encoding. */
export function projectSessionTabsForInventoryStream(
  snapshot: RuntimeMobileSessionTabsResult,
  clientKind: 'mobile' | 'runtime' | undefined,
  clientCapabilities: Parameters<typeof projectSessionTabAgentStatus>[2],
  hosts: ClientHostedPageHosts,
  scope?: MobileSessionTabSubscription['scope'],
  privateReader: string | null = null
): RuntimeMobileSessionTabsResult {
  const scoped = scope === 'agent-sessions' ? narrowSnapshotToAgentSessions(snapshot) : snapshot
  const projected = projectSessionTabsForClient(
    scoped,
    clientKind,
    clientCapabilities,
    hosts,
    false,
    privateReader
  )
  if (
    clientKind === 'mobile' ||
    !projected.tabs.some((tab) => tab.type === 'agent-session' && tab.chatStatus)
  ) {
    return projected
  }
  return {
    ...projected,
    tabs: projected.tabs.map((tab) => {
      if (tab.type !== 'agent-session' || !tab.chatStatus) {
        return tab
      }
      const { chatStatus: _phoneOnly, ...desktop } = tab
      return desktop
    })
  }
}
