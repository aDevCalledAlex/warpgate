import type { AppConfig, AppId } from './config.ts'

export async function loadApps<T>(
  configs: readonly AppConfig[],
  load: (config: AppConfig) => Promise<T>,
  reportError: (id: AppId, error: unknown) => void,
  options: { timeoutMs?: number; closeLate?: (value: T) => Promise<void> } = {},
): Promise<Map<AppId, T>> {
  const loaded = new Map<AppId, T>()
  // Concurrent cold imports on a busy workstation have exceeded a minute.
  const timeoutMs = options.timeoutMs ?? 120_000
  await Promise.all(configs.map(async (config) => {
    let timeout: NodeJS.Timeout | undefined
    let expired = false
    try {
      const loading = load(config).then(async value => {
        if (expired) {
          try { await options.closeLate?.(value) }
          catch (error) { reportError(config.id, error) }
          return value
        }
        return value
      })
      const deadline = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          expired = true
          reject(new Error(`${config.id} startup timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      })
      loaded.set(config.id, await Promise.race([loading, deadline]))
    } catch (error) {
      reportError(config.id, error)
    } finally {
      clearTimeout(timeout)
    }
  }))
  return loaded
}
