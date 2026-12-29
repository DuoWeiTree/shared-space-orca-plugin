// 在 Orca 外面跑后台用的替身：只实现后台用到的那几个接口。
import type { OrcaWorkerApi } from 'orca/worker'

export type FakeOrca = {
  orca: OrcaWorkerApi
  request(name: string, input?: unknown): Promise<any>
  posts: { event: string; payload: unknown }[]
  onPost: ((event: string, payload: unknown) => void) | null
  vault: Map<string, string>
  logs: string[]
  status: Record<string, unknown>[]
  setProtection(status: 'os-keyring' | 'unavailable'): void
}

export function fakeOrca(vault = new Map<string, string>()): FakeOrca {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>()
  let protection = 'os-keyring'
  const fake: FakeOrca = {
    posts: [], onPost: null, vault, logs: [], status: [],
    setProtection: (s) => { protection = s },
    request: async (name, input) => {
      const h = handlers.get(name)
      if (!h) throw Object.assign(new Error(`没有 ${name}`), { code: 'unknown_method' })
      // 和 Orca 一样只能过 JSON。
      return JSON.parse(JSON.stringify((await h(input === undefined ? undefined : JSON.parse(JSON.stringify(input)), { panel: { id: 'p', surface: 'panel', contributionId: 'files' }, signal: new AbortController().signal })) ?? null))
    },
    orca: {
      grantedCapabilities: ['secrets:own'],
      log: (line: string) => { fake.logs.push(line) },
      panels: {
        handle: (name: string, h: (input: unknown, ctx: unknown) => unknown) => { handlers.set(name, h); return { dispose() {} } },
        post: (event: string, payload: unknown) => { fake.posts.push({ event, payload }); fake.onPost?.(event, payload) }
      },
      secrets: {
        get: async (k: string) => vault.get(k) ?? null,
        set: async (k: string, v: string) => { vault.set(k, v) },
        delete: async (k: string) => { vault.delete(k) }
      },
      host: {
        call: async (method: string, params: Record<string, unknown>) => {
          if (method === 'secrets.protection') return { status: protection }
          if (method === 'statusBar.update') { fake.status.push(params); return null }
          throw Object.assign(new Error(method), { code: 'unknown_method' })
        }
      }
    } as unknown as OrcaWorkerApi
  }
  return fake
}
