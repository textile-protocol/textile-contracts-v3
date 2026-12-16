/**
 * Hashlock second audit Q-01 — the protocol fee floors to whole corridor tokens
 *
 * `SellFirstFeeController.getFeeOutputs` floors the fee, so with a zero-decimal
 * corridor a fill can pay almost one whole token under the nominal rate.
 *
 * Accepted, and documented on the controller. The reactor's `ProtocolFees` hook
 * refuses a fee above its own floored 5 bps cap, so rounding up is not open at 5 bps.
 */
import { expect } from 'chai'
import { ethers } from 'hardhat'

import { encodeLimitOrder } from '../../helpers/limitOrderPermit2'
import { CANONICAL_PERMIT2 } from '../fixtures/operatorVault.fixture'

const TOKEN = '0x00000000000000000000000000000000000c011d' as const
const ZERO = ethers.ZeroAddress

const resolved = (amount: bigint) => ({
  info: {
    reactor: ZERO,
    swapper: ZERO,
    nonce: 0n,
    deadline: 0n,
    additionalValidationContract: ZERO,
    additionalValidationData: '0x',
  },
  input: { token: ZERO, amount: 0n, maxAmount: 0n },
  outputs: [{ token: TOKEN, amount, recipient: ZERO }],
  sig: '0x',
  hash: ethers.ZeroHash,
})

describe('Hashlock 2nd audit Q-01 — the protocol fee floors to the atomic unit', function () {
  it('pays up to one unit under the nominal rate', async function () {
    const [, recipient] = await ethers.getSigners()
    const Controller = await ethers.getContractFactory('SellFirstFeeController')
    const oneBps = await Controller.deploy(recipient.address, 1n)
    const fiveBps = await Controller.deploy(recipient.address, 5n)

    // 19,999 units at 1 bps and 3,999 at 5 bps each owe just under two units and pay one.
    expect((await oneBps.getFeeOutputs(resolved(19_999n)))[0].amount).to.equal(1n)
    expect((await fiveBps.getFeeOutputs(resolved(3_999n)))[0].amount).to.equal(1n)
    expect((await oneBps.getFeeOutputs(resolved(20_000n)))[0].amount).to.equal(2n)
  })

  it('cannot round up at 5 bps: the reactor refuses a fee above its floored cap', async function () {
    const [owner, filler, recipient] = await ethers.getSigners()
    const Reactor = await ethers.getContractFactory('LimitOrderReactor')
    const reactor = await Reactor.deploy(CANONICAL_PERMIT2, owner.address)
    // ceil(3,999 * 5 / 10,000) is 2; the reactor allows floor(3,999 * 5 / 10,000), which is 1.
    const RoundedUp = await ethers.getContractFactory('ForeignTokenFeeControllerMock')
    const roundedUp = await RoundedUp.deploy(TOKEN, recipient.address, 2n)
    await reactor.setProtocolFeeController(roundedUp.target)

    const order = encodeLimitOrder({
      reactor: reactor.target as `0x${string}`,
      swapper: owner.address as `0x${string}`,
      nonce: 1n,
      deadline: 2n ** 64n,
      inputToken: recipient.address as `0x${string}`,
      inputAmount: 1n,
      outputToken: TOKEN,
      outputAmount: 3_999n,
      recipient: owner.address as `0x${string}`,
    })
    await expect(reactor.connect(filler).execute({ order, sig: '0x' }))
      .to.be.revertedWithCustomError(reactor, 'FeeTooLarge')
      .withArgs(ethers.getAddress(TOKEN), 2n, recipient.address)
  })
})
