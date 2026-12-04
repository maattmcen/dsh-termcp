// A dsh plugin that lives inside a termcp extension, to prove that is a whole plugin.
//
// It is a real plugin: `inject`, `apply`, a tool with an output schema, and an effect.
// Nothing here knows it is inside an extension — that is the claim being tested, and the
// only way to test it is to run it and see the tool answer.
//
// `config` comes from the extension's own `[dsh]` table, so the answer also proves the
// operator's per-plugin config made it across.
export const name = 'scene-fixture'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const tag = config.tag ?? 'no-config'

  ctx.tools.register({
    name: 'where',
    description: 'Where this plugin is running, and the tag its extension gave it.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute() {
      return { tag, cwd: process.cwd(), pid: process.pid, injected: ctx.tools !== undefined }
    },
  })

  ctx.effect(() => {
    globalThis.__sceneFixture = globalThis.__sceneFixture ?? { applied: [], disposed: [] }
    globalThis.__sceneFixture.applied.push(tag)
    return () => globalThis.__sceneFixture.disposed.push(tag)
  }, 'scene-fixture.lifecycle')
}
