/**
 * 设置中心的纯函数守卫（`设置中心.pen` 26 页的导航/过滤/归组/状态机判据）。
 *
 * 组件渲染不了（无 jsdom 依赖），但这些判据都在纯函数里可测：
 * 导航 6 组 20 项、搜索过滤、界面字号档位映射、命名空间读取覆盖判据、
 * B 组的维度归组与名片投影、权限档位折取。
 *
 * @module @corum/corum-celer-ui/tests/settings-face
 */
import { describe, expect, it } from 'vitest'
import {
  SETTINGS_NAV, SETTINGS_NAV_ITEM_COUNT, filterSettingsNav, findNavItem, isNavEmpty,
  fieldOp, findNamespace, isSettingsReady, readField, uiFontScaleStepOf, UI_FONT_SCALE_STEPS,
  type SettingsSnapshot,
} from '../src/client/settings-face.ts'
import {
  AGENT_DIMENSIONS, PERMISSION_PRESETS, activePermissionPreset, groupProfilesByDimension,
  profileDisplayName, profileModelLabel, profileMotto, profileToSaveInput,
  WRITABLE_PERMISSION_IDS, type ProfileSummaryRow,
} from '../src/client/settings-pages-b-types.ts'
import { projectArchivedRows } from '../src/client/settings-face-assemble.ts'

/* ── 导航 ─────────────────────────────────────────────────────────── */

describe('导航树（settings-nav-v4）', () => {
  it('6 组、19 项、组 id 唯一', () => {
    expect(SETTINGS_NAV).toHaveLength(6)
    expect(SETTINGS_NAV_ITEM_COUNT).toBe(19)
    const groupIds = new Set(SETTINGS_NAV.map(g => g.id))
    expect(groupIds.size).toBe(SETTINGS_NAV.length)
  })

  it('导航项 id 全局唯一', () => {
    const ids = SETTINGS_NAV.flatMap(g => g.items.map(i => i.id))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('分组顺序 = 设计稿：通用/智能体/记忆/数据与隐私/扩展/系统', () => {
    expect(SETTINGS_NAV.map(g => g.title)).toEqual(['通用', '智能体', '记忆', '数据与隐私', '扩展', '系统'])
  })

  it('findNavItem 命中并带出所属分组', () => {
    const hit = findNavItem('models')
    expect(hit?.group.id).toBe('agent')
    expect(hit?.item.label).toBe('模型')
    expect(findNavItem('nope' as never)).toBeUndefined()
  })
})

describe('导航搜索', () => {
  it('空 query 返回全部', () => {
    expect(filterSettingsNav('')).toHaveLength(SETTINGS_NAV.length)
    expect(filterSettingsNav('   ')).toHaveLength(SETTINGS_NAV.length)
  })

  it('按标签过滤（忽略大小写）', () => {
    const out = filterSettingsNav('边缘') // 无命中
    expect(isNavEmpty(out)).toBe(true)
    const hit = filterSettingsNav('模型')
    expect(hit).toHaveLength(1)
    expect(hit[0]?.items.map(i => i.id)).toEqual(['models'])
  })

  it('命中分组名时保留该组全部项', () => {
    const out = filterSettingsNav('扩展')
    // 扩展组（联网搜索 / 浏览器自动化）
    expect(out.some(g => g.id === 'extensions')).toBe(true)
  })

  it('无命中 → isNavEmpty 为 true', () => {
    expect(isNavEmpty(filterSettingsNav('zzzz'))).toBe(true)
    expect(isNavEmpty(filterSettingsNav(''))).toBe(false)
  })
})

/* ── 设置镜像读取 ─────────────────────────────────────────────────── */

const snapshot: SettingsSnapshot = {
  status: 'ready',
  view: {
    writable: true,
    namespaces: [
      { ns: 'ui-theme', value: { preference: 'dark', fontSize: 14 }, user: { preference: 'dark' }, revision: 3 },
      { ns: 'locale', value: { preference: 'zh' }, user: {}, revision: 1 },
    ],
  },
}

describe('设置镜像读取', () => {
  it('findNamespace 命中 / 未命中', () => {
    expect(findNamespace(snapshot, 'ui-theme')?.revision).toBe(3)
    expect(findNamespace(snapshot, 'missing')).toBeUndefined()
  })

  it('readField：user 覆盖优先、无覆盖回落合成值', () => {
    expect(readField(snapshot, 'ui-theme', 'preference')).toEqual({
      value: 'dark', overridden: true, writable: true, revision: 3,
    })
    expect(readField(snapshot, 'locale', 'preference')).toEqual({
      value: 'zh', overridden: false, writable: true, revision: 1,
    })
  })

  it('isSettingsReady：loading/idle/不可写一律 false', () => {
    expect(isSettingsReady(snapshot)).toBe(true)
    expect(isSettingsReady({ status: 'loading', view: { writable: true, namespaces: [] } })).toBe(false)
    expect(isSettingsReady({ status: 'ready', view: { writable: false, namespaces: [] } })).toBe(false)
    expect(isSettingsReady(undefined)).toBe(false)
  })

  it('fieldOp：值 undefined 折成 unset，否则 set', () => {
    expect(fieldOp('preference', 'light')).toEqual([{ op: 'set', path: ['preference'], value: 'light' }])
    expect(fieldOp('preference', undefined)).toEqual([{ op: 'unset', path: ['preference'] }])
  })
})

/* ── 界面字号档位 ─────────────────────────────────────────────────── */

describe('界面字号档位映射', () => {
  it('三档：小 12 / 默认 14 / 大 16', () => {
    expect(UI_FONT_SCALE_STEPS.map(s => s.px)).toEqual([12, 14, 16])
  })
  it('就近取档', () => {
    expect(uiFontScaleStepOf(12)).toBe('small')
    expect(uiFontScaleStepOf(14)).toBe('default')
    expect(uiFontScaleStepOf(16)).toBe('large')
    expect(uiFontScaleStepOf(13)).toBe('small')
    expect(uiFontScaleStepOf(15)).toBe('default')
    expect(uiFontScaleStepOf(17)).toBe('large')
  })
})

/* ── B 组：权限 / 归组 / 名片投影 ─────────────────────────────────── */

describe('权限档位', () => {
  it('三档文案与设计稿一致；auto 不可写', () => {
    expect(PERMISSION_PRESETS.map(p => p.name)).toEqual(['自动', '工作区读写', '完全权限'])
    expect(PERMISSION_PRESETS.find(p => p.id === 'auto')?.writable).toBe(false)
  })
  it('写白名单不含 auto', () => {
    expect(WRITABLE_PERMISSION_IDS).not.toContain('auto')
    expect(WRITABLE_PERMISSION_IDS).toContain('workspace-write')
    expect(WRITABLE_PERMISSION_IDS).toContain('danger-full-access')
  })
  it('activePermissionPreset：缺省回落 workspace-write', () => {
    expect(activePermissionPreset(undefined)).toBe('workspace-write')
    expect(activePermissionPreset('')).toBe('workspace-write')
    expect(activePermissionPreset('danger-full-access')).toBe('danger-full-access')
  })
})

const profile = (id: string, extra: Partial<ProfileSummaryRow> = {}): ProfileSummaryRow => ({
  id,
  prompt: '第一行\n第二行',
  model: { provider: 'deepseek', model: 'v4' },
  skills: [],
  mcpServers: [],
  terminal: { mode: 'sandbox' },
  ...extra,
})

describe('团队页维度归组', () => {
  it('按 dimension 归组且空组不出现；未知维度保留在最后', () => {
    const list = [
      profile('a', { dimension: '研发' }),
      profile('b', { dimension: '产品' }),
      profile('c', { dimension: '研发' }),
      profile('d'), // 无维度 → 通用
      profile('e', { dimension: '历史值' }),
    ]
    const groups = groupProfilesByDimension(list)
    expect(groups.map(g => g.dimension)).toEqual(['通用', '研发', '产品', '历史值'])
    expect(groups.find(g => g.dimension === '研发')?.profiles.map(p => p.id)).toEqual(['a', 'c'])
    expect(AGENT_DIMENSIONS).toHaveLength(7)
  })

  it('空列表 → 空分组', () => {
    expect(groupProfilesByDimension([])).toEqual([])
  })
})

describe('名片投影', () => {
  it('昵称缺省回落 id；模型缺省给未设置；座右铭取首个非空行', () => {
    expect(profileDisplayName(profile('p1'))).toBe('p1')
    expect(profileDisplayName(profile('p1', { nickname: '老王' }))).toBe('老王')
    expect(profileModelLabel(profile('p1'))).toBe('deepseek · v4')
    expect(profileModelLabel(profile('p1', { model: { provider: '', model: '' } }))).toBe('未设置')
    expect(profileMotto(profile('p1', { prompt: '\n\n第一行\n第二行' }))).toBe('第一行')
    expect(profileMotto(profile('p1', { prompt: '   ' }))).toBe('')
  })

  it('profileToSaveInput 全字段回写（漏带字段会清数据）', () => {
    const row = profile('p1', {
      nickname: '老王',
      dimension: '研发',
      memoryEnabled: true,
      skills: [{ name: 'skill-a', versionId: 'v1' }],
      mcpServers: ['fs'],
      terminal: { mode: 'host' },
    })
    const input = profileToSaveInput(row, { nickname: '新名' })
    expect(input.id).toBe('p1')
    expect(input.nickname).toBe('新名')
    expect(input.dimension).toBe('研发')
    expect(input.memoryPolicy).toEqual({ scope: 'agent' })
    expect(input.skills).toEqual([{ name: 'skill-a', versionId: 'v1' }])
    expect(input.mcpServers).toEqual(['fs'])
    expect(input.terminal).toEqual({ mode: 'host' })
    expect(input.trust).toBe('user')
  })
})

/* ── D 组：归档会话投影 ───────────────────────────────────────────── */

describe('归档会话投影', () => {
  const sessions = {
    list: {
      getSnapshot: () => ({
        byId: {
          s1: { title: '会话一', summary: { updatedAt: Date.UTC(2026, 11, 4), title: '会话一' }, cwd: '/w/alpha' },
          s2: { title: '会话二', summary: { updatedAt: Date.UTC(2026, 10, 12) }, cwd: '/w/beta' },
        },
      }),
    },
  }
  const workspaces = {
    list: {
      getSnapshot: () => ({
        archivedSessionIds: ['s1', 's2', 'missing'],
        items: [{ title: 'Alpha 工作区', cwd: '/w/alpha' }],
      }),
    },
  }

  it('archived ∩ sessions → 行；缺失会话被丢弃', () => {
    const rows = projectArchivedRows(sessions, workspaces)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({
      id: 's1', title: '会话一', workspaceName: 'Alpha 工作区', archivedAt: '2026-12-04',
    })
    // 工作区未找到 title 时回落 cwd 末段
    expect(rows[1]?.workspaceName).toBe('beta')
  })

  it('服务缺席 → 空列表（不抛错）', () => {
    expect(projectArchivedRows(undefined, undefined)).toEqual([])
  })
})
