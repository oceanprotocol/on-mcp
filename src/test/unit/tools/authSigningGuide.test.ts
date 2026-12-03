import { expect } from 'chai'

import {
  P2P_AUTH_SIGNING_GUIDE,
  P2P_AUTH_SIGNING_POINTER
} from '../../../tools/p2pSchemas.js'

/**
 * The agent-facing signing guide (also served as the `ocean://docs/auth-signing` resource) encodes
 * ocean.js v11's signed-message contract. A silent drift here produces node-rejected signatures,
 * so pin the load-bearing claims.
 */
describe('P2P auth signing guide (v11 contract)', () => {
  it('states the target peerId is appended for every signed command (not just createAuthToken)', () => {
    expect(P2P_AUTH_SIGNING_GUIDE).to.match(/every signed command/i)
    // The pre-v11 rule — peerId empty for all commands except createAuthToken — must be gone.
    expect(P2P_AUTH_SIGNING_GUIDE).to.not.match(/empty.*except/i)
    expect(P2P_AUTH_SIGNING_GUIDE).to.not.match(/pre-v9/i)
  })

  it('steers agents to the create_auth_token tool instead of hand-building its signature', () => {
    expect(P2P_AUTH_SIGNING_GUIDE).to.match(/create_auth_token/)
    expect(P2P_AUTH_SIGNING_GUIDE).to.match(/do not hand-build/i)
  })

  it('keeps the compact pointer referencing the auth-signing resource', () => {
    expect(P2P_AUTH_SIGNING_POINTER).to.contain('ocean://docs/auth-signing')
  })
})
