/**
 * Hashlock second audit L-01 — the vault validates orders the fee controller never fills
 *
 * `VaultPolicy` rejects only a zero output. `SellFirstFeeController` reverts an
 * output whose floored fee is zero, so with a whole-token corridor a buy under
 * `ceil(10_000 / FEE_BPS)` tokens passes `isValidSignature` and cannot fill, and
 * lowering the rate raises that minimum.
 *
 * Documented, not changed. The reactor applies the fee before Permit2 asks the
 * vault, so a check in the vault could not change how a fill ends and would add
 * gas to every fill. The minimum is stated on the controller and on the policy.
 */
import { expect } from 'chai'
import { ethers } from 'hardhat'

import { encodeLimitOrder } from '../../helpers/limitOrderPermit2'
import {
  CANONICAL_PERMIT2,
  ERC1271_MAGIC,
  deployOperatorVault,
  usdt,
  type DeployedVault,
} from '../fixtures/operatorVault.fixture'
import { seedShares } from '../helpers/vaultLifecycle'
import { signVaultEnvelope } from '../helpers/vaultSignatures'

let nonce = 1n

async function deploy(feeBps: bigint) {
  const ctx = await deployOperatorVault({ realUniswapX: true, corridorDecimals: 0, minDepositCorridor: 1n })
  await seedShares(ctx, ctx.lp1, usdt(10_000n))
  const reactor = await ethers.getContractAt('LimitOrderReactor', ctx.reactor)
  const Controller = await ethers.getContractFactory('SellFirstFeeController')
  const useFee = async (bps: bigint) => {
    const controller = await Controller.deploy(ctx.feeRecipient.address, bps)
    await reactor.setProtocolFeeController(controller.target)
    return controller
  }
  await ctx.corridor.mint(ctx.other.address, 100_000n)
  await ctx.corridor.connect(ctx.other).approve(ctx.reactor, ethers.MaxUint256)
  return { ctx, reactor, useFee, controller: await useFee(feeBps) }
}

/** A corridor buy for `tokens` whole tokens, signed by both vault signers for `ctx.other`. */
async function buy(ctx: DeployedVault, tokens: bigint) {
  const block = await ethers.provider.getBlock('latest')
  const { hash, signature, params } = await signVaultEnvelope(ctx.strategy, ctx.risk, {
    reactor: ctx.reactor,
    vault: ctx.vault.target as string,
    permit2: CANONICAL_PERMIT2,
    chainId: 31337,
    nonce: ((await ctx.vault.tradingEpoch()) << 128n) | nonce++,
    deadline: BigInt(block!.timestamp + 600),
    inputToken: ctx.settlement.target as string,
    inputAmount: usdt(100n),
    outputToken: ctx.corridor.target as string,
    outputAmount: tokens,
    preferredFiller: ctx.preferredFiller,
    taker: ctx.other.address,
  })
  return { hash, signature, signed: { order: encodeLimitOrder(params), sig: signature } }
}

describe('Hashlock 2nd audit L-01 — the fee floor sits with the reactor, not the order policy', function () {
  it('validates an order one token under the floor, which the reactor refuses before asking the vault', async function () {
    const { ctx, reactor, controller } = await deploy(1n)
    const under = await buy(ctx, 9_999n)
    expect(await ctx.vault.isValidSignature(under.hash, under.signature)).to.equal(ERC1271_MAGIC)
    await expect(reactor.connect(ctx.other).execute(under.signed))
      .to.be.revertedWithCustomError(controller, 'FeeRoundsToZero')
      .withArgs(ctx.corridor.target, 9_999n)

    await reactor.connect(ctx.other).execute((await buy(ctx, 10_000n)).signed)
    expect(await ctx.corridor.balanceOf(ctx.vault.target)).to.equal(10_000n)
    expect(await ctx.corridor.balanceOf(ctx.feeRecipient.address)).to.equal(1n)
  })

  it('raises the smallest fillable order when the fee rate is lowered', async function () {
    const { ctx, reactor, useFee } = await deploy(5n)
    await reactor.connect(ctx.other).execute((await buy(ctx, 2_000n)).signed)

    const lower = await useFee(1n)
    await expect(reactor.connect(ctx.other).execute((await buy(ctx, 2_000n)).signed))
      .to.be.revertedWithCustomError(lower, 'FeeRoundsToZero')
      .withArgs(ctx.corridor.target, 2_000n)
  })
})
