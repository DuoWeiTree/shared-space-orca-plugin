// AI 技能的开关：用户点了「安装」才往 AI 工具的技能文件夹里放东西，选择记在 ai-skill.json 里。
import fs from 'node:fs'
import path from 'node:path'
import type { SkillFail, SkillState } from '../../protocol.ts'
import { describeError, errorCode, type Log } from '../log.ts'
import { hangSkill, SKILL, sweepSkill, type Hung } from './skill-link.ts'

export type Skill = ReturnType<typeof createSkill>

export function createSkill(o: { source: string; /** 用户的个人文件夹。 */ home: string; dir: string; log: Log; symlink?: typeof fs.symlinkSync }) {
  const { log } = o
  const file = path.join(o.dir, 'ai-skill.json')
  const record = path.join(o.dir, 'agent', 'skill.json')
  let install: boolean | null = null
  let saveFailed = false
  let stopped = false
  let hung: Hung | null = null
  /** 上一次装或移除时，没做成的位置。 */
  let fails = new Map<string, SkillFail>()

  /** ~/.claude 已经有了才算上它，不替用户新建。 */
  const roots = () => ['.agents', '.claude']
    .filter((d) => d === '.agents' || fs.existsSync(path.join(o.home, d)))
    .map((d) => path.join(o.home, d, 'skills'))

  /** 没有文件是没选过；写坏了也当没选过，不猜。 */
  const read = (): boolean | null => {
    try {
      const got = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as { install?: unknown } | null
      if (typeof got?.install !== 'boolean') throw Object.assign(new Error('install 不是 true 或 false'), { code: 'SS_BAD_CHOICE' })
      return got.install
    } catch (e) {
      if (errorCode(e) !== 'ENOENT') log.error('skill.choice_unreadable', { file, code: errorCode(e) ?? null, error: describeError(e) })
      return null
    }
  }
  const save = (next: boolean): boolean => {
    try {
      fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(`${file}.new`, `{"install": ${next}}\n`, { mode: 0o600 })
      fs.renameSync(`${file}.new`, file)
      install = next
      return true
    } catch (e) {
      log.error('skill.choice_not_saved', { file, install: next, error: describeError(e) })
      return false
    }
  }
  const put = () => {
    hung = hangSkill({ source: o.source, roots: roots(), record, log, ...(o.symlink ? { symlink: o.symlink } : {}) })
    fails = hung.fails
  }
  /** 收走自己放的，包括上次没来得及收的。 */
  const take = () => {
    hung?.off()
    hung = null
    fails = sweepSkill({ record, log })
  }
  const state = (): SkillState => {
    const paths = new Set([...roots().map((r) => path.join(r, SKILL)), ...fails.keys()])
    return { install, file, saveFailed, places: [...paths].map((p) => ({ path: p, fail: fails.get(p) ?? null })) }
  }

  return {
    state,
    start() {
      install = read()
      log.info('skill.choice', { file, install })
      try {
        if (install) put()
        else take() // 从自动装的旧版升级上来，旧版没收走的在这里收
      } catch (e) { // 技能出错不能连累看文件、传文件
        log.error('skill.start_failed', { record, install, code: errorCode(e) ?? null, error: describeError(e) })
      }
    },
    set(next: boolean): SkillState {
      if (stopped) { // 正在关闭：再放就没人收了
        log.warn('skill.set_after_stop', { install: next })
        return state()
      }
      saveFailed = false
      if (next) {
        if (save(true)) put() // 记不下来就不装，免得下次启动和现在不一样
        else saveFailed = true
      } else {
        take()
        saveFailed = !save(false)
      }
      const now = state()
      log[saveFailed || fails.size > 0 ? 'warn' : 'info']('skill.set', { install: next, saved: !saveFailed, places: now.places })
      return now
    },
    /** 停用、更新、卸载：收走，但记住的选择不变。 */
    stop() { stopped = true; hung?.off(); hung = null }
  }
}
