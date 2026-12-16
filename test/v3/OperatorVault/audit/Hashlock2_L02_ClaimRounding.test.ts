/**
 * Hashlock second audit L-02 — the last claim of a redemption epoch collects the rounding
 *
 * `OperatorVault.claim` pays each claim its floored share of what the epoch still
 * holds, and the last claim takes what is left. With a whole-token corridor one
 * rounding can hold back almost a token, so claim order moves whole tokens: a 1-wei
 * request that claims last collects one, and small claims made first are paid none.
 *
 * Acknowledged, not changed. No claim is paid under its floored share of the epoch,
 * so a redeemer loses less than one corridor token, and the epoch pays out exactly
 * what it reserved. An operator sizes `minRedeemShares` so that the smallest
 * redemption is worth many corridor tokens.
 */
import { expect } from 'chai'
import { ethers } from 'hardhat'

import { WAD, deployOperatorVault, usdt, type DeployedVault } from '../fixtures/operatorVault.fixture'
import { closeAndSettleRedeem, seedCorridorShares, seedShares } from '../helpers/vaultLifecycle'

const PRICE = 100n * WAD // one whole corridor token is worth 100 settlement
const TOKEN = usdt(200n) // shares behind one corridor token

describe('Hashlock 2nd audit L-02 — claim order moves the whole-token rounding of a redemption epoch', function () {
  /** 100,000 settlement and 1,000 whole corridor tokens behind 200,000 shares. */
  async function book(): Promise<DeployedVault> {
    const ctx = await deployOperatorVault({ corridorDecimals: 0, minDepositCorridor: 1n })
    await seedShares(ctx, ctx.lp1, usdt(100_000n), PRICE)
    await seedCorridorShares(ctx, ctx.lp2, 1_000n, PRICE)
    return ctx
  }

  /** A fresh redeemer per entry redeems that many shares, and they claim in that order. */
  async function redeem(ctx: DeployedVault, shares: bigint[]): Promise<bigint[]> {
    const { vault, corridor, lp1 } = ctx
    const redeemers = shares.map(() => ethers.Wallet.createRandom().connect(ethers.provider))
    for (const [i, redeemer] of redeemers.entries()) {
      await ethers.provider.send('hardhat_setBalance', [redeemer.address, '0xde0b6b3a7640000'])
      await vault.connect(lp1).transfer(redeemer.address, shares[i])
      await vault.connect(redeemer).requestRedeem(shares[i], redeemer.address, redeemer.address)
    }
    const epochId = await closeAndSettleRedeem(ctx, undefined, PRICE)
    const reserved = await vault.reservedCorridor()
    const epochShares = shares.reduce((sum, amount) => sum + amount, 0n)

    const paid: bigint[] = []
    for (const [i, redeemer] of redeemers.entries()) {
      await vault.connect(redeemer).claim(epochId, redeemer.address, redeemer.address)
      paid.push(await corridor.balanceOf(redeemer.address))
      // No claim is under its floored share of the epoch.
      expect(paid[i]).to.be.gte((reserved * shares[i]) / epochShares)
    }
    // The epoch pays out exactly what it reserved.
    expect(paid.reduce((sum, tokens) => sum + tokens, 0n)).to.equal(reserved)
    expect(await vault.reservedCorridor()).to.equal(0n)
    return paid
  }

  it('pays a 1-wei request a whole token when it claims last', async function () {
    const tenTokensEach = Array<bigint>(10).fill(10n * TOKEN)
    const paid = await redeem(await book(), [...tenTokensEach, 1n])
    expect(paid).to.deep.equal([9n, ...Array<bigint>(9).fill(10n), 1n])
  })

  it('pays small claims nothing when they come first, and the last claim their rounding', async function () {
    const underATokenEach = Array<bigint>(20).fill((9n * TOKEN) / 10n)
    const paid = await redeem(await book(), [...underATokenEach, 200n * TOKEN])
    expect(paid).to.deep.equal([...Array<bigint>(20).fill(0n), 218n])
  })
})
