import { expect } from 'chai'

import { nodeTargetSchema, timeoutMs } from '../../../tools/p2pSchemas.js'

/**
 * The P2P timeout contract shared by every node-targeted tool. A non-positive deadline must be
 * rejected up front — at the Zod input layer, before any handler runs — so for the indexing query
 * tools it can never reach `runQuery` and evict a healthy cached node or trigger a discovery
 * lookup. `timeoutMs` keeps the same rule as a defence-in-depth backstop for internal callers.
 */
describe('P2P timeout contract', () => {
  describe('nodeTargetSchema.timeout (Zod input validation)', () => {
    const schema = nodeTargetSchema.timeout

    it('accepts a positive number and an omitted value', () => {
      expect(schema.safeParse(5).success).to.equal(true)
      expect(schema.safeParse(0.5).success).to.equal(true)
      expect(schema.safeParse(undefined).success).to.equal(true)
    })

    it('rejects zero and negative deadlines before the handler runs', () => {
      expect(schema.safeParse(0).success, 'zero is rejected').to.equal(false)
      expect(schema.safeParse(-1).success, 'negative is rejected').to.equal(false)
    })
  })

  describe('timeoutMs (backstop)', () => {
    it('defaults to 10s only when the deadline is omitted', () => {
      expect(timeoutMs(undefined)).to.equal(10_000)
      expect(timeoutMs(5)).to.equal(5_000)
    })

    it('throws on an explicit non-positive or non-finite deadline (fail-closed)', () => {
      expect(() => timeoutMs(0)).to.throw(/Invalid timeout/)
      expect(() => timeoutMs(-1)).to.throw(/Invalid timeout/)
      expect(() => timeoutMs(Number.NaN)).to.throw(/Invalid timeout/)
      expect(() => timeoutMs(Number.POSITIVE_INFINITY)).to.throw(/Invalid timeout/)
    })
  })
})
