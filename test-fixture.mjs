// A child plugin for test-host.mjs: it records that it was applied, so the test can
// assert both halves of the loop — mounted when the ext asks, disposed when it stops.
export const name = 'fixture'

export function apply(ctx, config = {}) {
  const record = globalThis.__dshTermcpFixture ?? (globalThis.__dshTermcpFixture = { applied: [], disposed: [] })
  const id = config.id ?? 'default'
  record.applied.push(id)
  ctx?.effect?.(() => () => record.disposed.push(id), `fixture:${id}`)
  return () => record.disposed.push(id)
}
