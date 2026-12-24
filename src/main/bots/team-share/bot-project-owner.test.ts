import { threadFolderRegistration } from '../../ipc/repos/thread-folder-registration'
import { addLocalRepoFromPath } from '../../ipc/repos/local-repo-registration'
import * as choices from '../../runtime/rpc/methods/bots-agent-choices'
import { restoreProjectDevices } from '../bot-project-readers'
import { botHomeWriter } from '../bot-home-instruction-access'
import {
  captureThreadAdmission,
  verifyThreadAdmission
} from '../../runtime/agent-session/launch/thread-directory-generation'
import { mkdtemp, realpath, rm, rename, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tidyUpCandidates } from '../bot-memory-tidy-up-runtime'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { randomUUID } from 'node:crypto'
import { afterEach, it, expect, vi } from 'vitest'
import { bot as readBot } from './home-worker-start.test-support'
import { rig, settleTeammateRig, stubUserData } from './teammate-tabs.test-support'
import { botHomeFolder, writeBotHome, localBotHomeFilesystem } from '../bot-home'
import { startProjectChat } from '../bot-session-project-start'
import { checkedProject } from '../bot-session-project-access'
import type { RpcContext } from '../../runtime/rpc/core'

afterEach(settleTeammateRig)

it('founds one private tab for concurrent starts and keeps it out of share and phone inventories', async () => {
  const r = await rig()
  restoreProjectDevices(r.runtime, {
    isReadable: () => true,
    getDevice: (deviceId) => ({
      deviceId,
      name: 'desk',
      scope: 'runtime',
      pairedAt: 1,
      lastSeenAt: 1
    })
  })
  const bot = readBot(r)
  stubUserData()
  const home = botHomeFolder(bot)
  expect(home).toMatch(/orca-(?:teammate-user-data|tab-authority)-/)
  await writeBotHome(localBotHomeFilesystem, home, bot)
  r.runtime.serveOrcaProfile('owner-profile')
  const params = {
    botId: bot.id,
    agent: 'codex',
    projectRequestId: randomUUID(),
    projectTarget: { kind: 'none' }
  } as const
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: supply the dispatcher's authenticated desktop identity, without transport.
  const owner = {
    runtime: r.runtime,
    caller: { kind: 'paired-device', deviceId: 'owner-desk' },
    pairedDeviceId: 'owner-desk',
    clientKind: 'runtime',
    callerScope: { kind: 'runtime-paired', grants: [] }
  } as unknown as RpcContext
  const [opened, retried] = await Promise.all([
    startProjectChat(owner, bot, params),
    startProjectChat(owner, bot, params)
  ])
  expect(opened.sessionId).toBe(retried.sessionId)
  const id = opened.sessionId
  const record = r.host.deps.store.getRecord(id)!
  expect(record.botProjectRootId).toBe(id)
  expect((await checkedProject(record))?.instructions).toBe('')
  expect(JSON.stringify(await r.list('owner-desk'))).toContain(id)
  expect(tidyUpCandidates(bot, 0).map((row) => row.sessionId)).not.toContain(id)
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'orca-target-')))
  try {
    const path = join(parent, 'project')
    await mkdir(path)
    const registered = r.profile.createFolderWorkspace({
      projectGroupId: r.groupId,
      name: 'Project',
      folderPath: path
    })
    const selected = await startProjectChat(owner, bot, {
      ...params,
      projectRequestId: randomUUID(),
      projectTarget: { kind: 'workspace', workspaceId: folderWorkspaceKey(registered.id) }
    })
    const other = r.host.deps.store.getRecord(selected.sessionId)!
    expect(other.location.workspaceId).toBe(record.location.workspaceId)
    expect((await checkedProject(other))?.instructions).toContain(path)
    expect(JSON.stringify(await r.list('owner-other-desk'))).not.toContain(selected.sessionId)
    const streams = new Set<Parameters<typeof r.host.subscribeTurnCompletions>[0]>()
    const subscribe = r.host.subscribeTurnCompletions
    vi.spyOn(r.host, 'subscribeTurnCompletions').mockImplementation((s) => {
      streams.add(s)
      return subscribe(s)
    })
    const events = r.stream('owner-desk', 'agentSession.subscribeTurnCompletions', {
      includePrompts: true
    })
    const otherEvents = r.stream('owner-other-desk', 'agentSession.subscribeTurnCompletions', {
      includePrompts: true
    })
    const complete = (sessionId: string, turnId: string) => {
      for (const stream of streams) {
        stream.emit({
          type: 'completion',
          completion: {
            sessionId,
            turnId,
            scope: other.location,
            outcome: 'success',
            completedAt: 100
          }
        })
        stream.emit({
          type: 'prompt',
          prompt: { sessionId, promptId: turnId, scope: other.location, raisedAt: 100 }
        })
      }
    }
    const statuses = r.stream('owner-desk', 'agentSession.subscribeStatus', null)
    const sibling = r.stream('owner-other-desk', 'agentSession.subscribeStatus', null)
    const chat = r.stream('owner-desk', 'agentSession.subscribe', {
      sessionId: selected.sessionId,
      capabilities: { promptSuggestions: 1 }
    })
    await vi.waitFor(() => {
      expect(statuses[0]).toMatchObject({ ok: true })
      expect(sibling[0]).toMatchObject({ ok: true })
      expect(JSON.stringify(chat)).toContain('promptSuggestion')
    })
    await vi.waitFor(() => expect(streams.size).toBeGreaterThanOrEqual(2))
    complete(selected.sessionId, 'private-turn')
    complete(id, 'no-project-turn')
    await vi.waitFor(() => expect(JSON.stringify(events)).toContain('private-turn'))
    expect(JSON.stringify(events)).toContain('no-project-turn')
    expect(JSON.stringify(otherEvents)).not.toContain(selected.sessionId)
    expect(JSON.stringify(otherEvents)).not.toContain(id)
    await r.host.deps.store.setUserConversationName(
      selected.sessionId,
      'Private workspace title',
      'rename'
    )
    r.host.publishConversationName(selected.sessionId)
    r.host.publishPromptSuggestion(selected.sessionId, {
      id: 'one',
      text: 'Private first suggestion'
    })
    await vi.waitFor(() => {
      expect(JSON.stringify(statuses)).toContain('Private workspace title')
      expect(JSON.stringify(chat)).toContain('Private first suggestion')
    })
    expect(JSON.stringify(sibling)).not.toContain(selected.sessionId)
    const offset = statuses.length
    const permit = captureThreadAdmission(other)!
    const unrelated = captureThreadAdmission(record)!
    r.profile.updateFolderWorkspace(registered.id, { isArchived: true })
    r.profile.updateFolderWorkspace(registered.id, { isArchived: false })
    expect(() => verifyThreadAdmission(permit, other)).toThrow('thread_directory_changed')
    verifyThreadAdmission(unrelated, record)
    complete(selected.sessionId, 'revoked-turn')
    complete(id, 'still-allowed')
    await vi.waitFor(() => expect(JSON.stringify(events)).toContain('still-allowed'))
    expect(JSON.stringify(events)).not.toContain('revoked-turn')
    expect(JSON.stringify(otherEvents)).not.toContain('still-allowed')
    r.host.publishPromptSuggestion(selected.sessionId, { id: 'two', text: 'Revoked suggestion' })
    r.host.publishConversationName(selected.sessionId)
    r.host.publishConversationName(id)
    await vi.waitFor(() => expect(JSON.stringify(statuses.slice(offset))).toContain(id))
    expect(JSON.stringify(statuses.slice(offset))).not.toContain(selected.sessionId)
    expect(JSON.stringify(statuses.slice(offset))).not.toContain('Private workspace title')
    expect(JSON.stringify(chat)).not.toContain('Revoked suggestion')
    expect(JSON.stringify(sibling)).not.toContain(selected.sessionId)
    await expect(checkedProject(other)).rejects.toThrow('bot_project_paused')
    const replacement = await startProjectChat(owner, bot, {
      ...params,
      projectRequestId: randomUUID(),
      projectTarget: { kind: 'workspace', workspaceId: folderWorkspaceKey(registered.id) }
    })
    await rename(path, join(parent, 'retired'))
    await mkdir(path)
    await expect(
      checkedProject(r.host.deps.store.getRecord(replacement.sessionId)!)
    ).rejects.toThrow('bot_project_changed')
    expect((await checkedProject(record))?.instructions).toBe('')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
  expect(JSON.stringify(await r.list('owner-phone', undefined, undefined, 'mobile'))).not.toContain(
    id
  )
  expect(JSON.stringify(await r.list('mate-desk'))).not.toContain(id)
  expect(
    await r.send('mate-desk', 'agentSession.reveal', { sessionId: id, navigation: 'caller' })
  ).toMatchObject({ ok: false })
  r.runtime.serveOrcaProfile('other-profile')
  expect(JSON.stringify(await r.list('owner-desk'))).not.toContain(id)
  expect(
    await r.send('owner-desk', 'agentSession.reveal', { sessionId: id, navigation: 'caller' })
  ).toMatchObject({ ok: false })
})

it('keeps the catalog unchanged when a Home writer or a window switch intervenes before registration', async () => {
  const r = await rig()
  const bot = readBot(r)
  stubUserData()
  const home = botHomeFolder(bot)
  await writeBotHome(localBotHomeFilesystem, home, bot)
  r.runtime.serveOrcaProfile('owner-profile')
  const workspaceKey = folderWorkspaceKey(bot.folderWorkspaceId)
  const path = await realpath(await mkdtemp(join(tmpdir(), 'orca-pick-')))
  const before = r.profile.getRepos()
  let active = 'desk'
  let enabled = true
  let interrupt = () => {
    active = 'other'
  }
  let removed = () => {}
  try {
    vi.spyOn(r.runtime, 'threadWindowGeneration').mockReturnValue('bound')
    vi.spyOn(r.runtime.windowOwnership, 'activeWorkspaceOf').mockReturnValue({
      hostId: 'local',
      workspaceKey
    })
    vi.spyOn(r.runtime.bots, 'enabled').mockImplementation(() => enabled)
    vi.spyOn(r.runtime, 'subscribeStructuredAgentAvailability').mockImplementation((read) => {
      read([{ agent: 'codex', state: 'available' }])
      removed = () => read([])
      return () => {
        removed = () => {}
      }
    })
    vi.spyOn(choices, 'hostOffersNewChatAgent').mockResolvedValue(true)
    const register = threadFolderRegistration(r.profile, r.runtime, (root, kind, name, verify) =>
      addLocalRepoFromPath(r.profile, root, kind, name, {
        beforeRegister: async () => {
          const commit = await verify()
          interrupt()
          return commit
        }
      })
    )
    const request = {
      path,
      workspaceId: workspaceKey,
      menu: 'menu',
      purpose: 'bot-side-chat',
      botId: bot.id
    } as const
    const confirm = async () => {
      const draft = await register(1, request, () => active)
      expect(draft.confirmation).toBeTruthy()
      return register(
        1,
        { ...request, confirmation: draft.confirmation, agent: 'codex' },
        () => active
      )
    }
    const unlock = await botHomeWriter(home)
    try {
      await expect(confirm()).rejects.toThrow('bot_context_home_in_use')
    } finally {
      await unlock?.()
    }
    await expect(confirm()).rejects.toThrow('bot_project_denied')
    expect(active).toBe('other')
    active = 'desk'
    interrupt = () => {
      enabled = false
    }
    await expect(confirm()).rejects.toThrow('bot_project_denied')
    expect(r.profile.getRepos()).toEqual(before)
    enabled = true
    interrupt = () => removed()
    await expect(confirm()).rejects.toThrow('bot_project_denied')
    expect(r.profile.getRepos()).toEqual(before)
  } finally {
    vi.restoreAllMocks()
    await rm(path, { recursive: true, force: true })
  }
})
