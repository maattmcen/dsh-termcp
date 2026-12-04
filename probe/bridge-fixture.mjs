// A plugin with tools, mounted the way dsh-termcp mounts one.
//
// Its `ctx.tools.register` must NOT reach dsh's tool list. It should reach the bridge, be
// served over MCP, be mounted by termcp as an extension, and answer `term call`. That
// whole path is what this file's tools are for.
export const name = 'bridge-fixture'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const tag = config.tag ?? 'fixture'

  ctx.tools.register({
    name: 'echo',
    description: 'Echo the value back, unchanged.',
    parameters: {
      type: 'object',
      properties: { value: { type: 'string', description: 'anything at all' } },
      required: ['value'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      return { echoed: args.value, tag }
    },
  })

  ctx.tools.register({
    name: 'fail',
    description: 'Always throws, with the message it is given.',
    parameters: {
      type: 'object',
      properties: { message: { type: 'string' } },
      required: ['message'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      throw new Error(args.message)
    },
  })

  // A lifecycle effect, so a test can prove the mount is a real one and the unmount
  // really disposes.
  ctx.effect(() => {
    globalThis.__bridgeFixture = globalThis.__bridgeFixture ?? { applied: [], disposed: [] }
    globalThis.__bridgeFixture.applied.push(tag)
    return () => globalThis.__bridgeFixture.disposed.push(tag)
  }, 'bridge-fixture.lifecycle')
}
