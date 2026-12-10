import { time } from '@nomicfoundation/hardhat-network-helpers'
import { expect } from 'chai'
import { ethers } from 'hardhat'

import {
  DAY,
  WAD,
  defaultInit,
  deployOperatorVault,
} from './fixtures/operatorVault.fixture'
import { signedExecutorOrder } from './helpers/executor'
import {
  closeAndSettleRedeem,
  closeRedeem,
  seedCorridorShares,
  seedShares,
} from './helpers/vaultLifecycle'
import {
  attestationSignatures,
  freshAttestation,
} from './helpers/vaultSignatures'

const PRICE = 54n * 10n ** 12n // 0.000054 USDT per IDRX
const MIN_IDRX = 184_500n
const USDT = (amount: bigint, decimals: number) =>
  amount * 10n ** BigInt(decimals)
const idrxValue = (amount: bigint, decimals: number) =>
  USDT(amount * 54n, decimals - 6)

describe('OperatorVault — whole-token corridor', function () {
  it('still rejects zero-decimal settlement and invalid corridor metadata', async function () {
    const ctx = await deployOperatorVault()
    const Token = await ethers.getContractFactory('ERC20Mock')
    const zero = await Token.deploy('Whole', 'WHOLE', 0)
    const high = await Token.deploy('High', 'HIGH', 19)
    const None = await ethers.getContractFactory('NoDecimalsToken')
    const none = await None.deploy()
    const init = defaultInit(ctx)
    init.settlementAsset = await zero.getAddress()
    init.corridorAsset = await ctx.corridor.getAddress()
    const factory = ctx.factory.connect(ctx.operatorAdmin)
    await expect(factory.deployVault(init)).to.be.revertedWithCustomError(
      ctx.vault,
      'InvalidDecimals'
    )

    init.settlementAsset = await ctx.settlement.getAddress()
    init.corridorAsset = await high.getAddress()
    await expect(factory.deployVault(init)).to.be.revertedWithCustomError(
      ctx.vault,
      'InvalidDecimals'
    )
    init.corridorAsset = await none.getAddress()
    await expect(factory.deployVault(init)).to.be.reverted
  })

  for (const [decimals, feeBps] of [
    [6, 3n],
    [18, 2n],
  ] as const) {
    describe(`${decimals}-decimal settlement`, function () {
      const stable = (amount: bigint) => USDT(amount, decimals)
      const value = (amount: bigint) => idrxValue(amount, decimals)
      const config = {
        settlementDecimals: decimals,
        corridorDecimals: 0,
        minDepositAssets: stable(10n),
        minRedeemShares: stable(1n),
        minDepositCorridor: MIN_IDRX,
        maxOrderInputCorridor: 18_450_000_000n,
        maxOrderInputSettlement: stable(1_000_000n),
        depositEpochDuration: 300,
        redemptionEpochDuration: 300,
      }

      it('prices both deposits, keeps pending IDRX out of NAV, and mints fees in settlement share units', async function () {
        const ctx = await deployOperatorVault({
          ...config,
          managementFeeWad: WAD / 100n,
          performanceFeeWad: WAD / 10n,
          perfFloorEnabled: true,
        })
        const { vault, lp1, lp2 } = ctx
        await seedShares(ctx, lp1, stable(100n), PRICE)
        expect(await vault.decimals()).to.equal(decimals)
        expect(await vault.corridorDecimals()).to.equal(0)
        const deposit = vault.connect(lp2)
        await expect(
          deposit.requestDepositCorridor(
            MIN_IDRX - 1n,
            lp2.address,
            lp2.address
          )
        ).to.be.revertedWithCustomError(vault, 'BelowMinSize')
        await deposit.requestDepositCorridor(MIN_IDRX, lp2.address, lp2.address)
        const id = await vault.currentCorridorDepositEpochId()
        expect(await vault.quotableCorridor()).to.equal(0n)
        expect(await vault.totalAssets()).to.equal(stable(100n))

        // The positive checkpoint mints both fee legs while pending corridor remains excluded.
        await ctx.settlement.mint(vault.target, stable(10n))
        await time.increase(DAY)
        await vault.closeDepositEpoch(id)
        const feeBefore = await vault.balanceOf(ctx.feeRecipient.address)
        const att = await freshAttestation(vault, id, PRICE)
        expect(att.freeCorridor).to.equal(0n)
        const signatures = await attestationSignatures(ctx, att)
        await expect(vault.processDepositEpoch(id, att, ...signatures)).to.emit(
          vault,
          'FeeAccrued'
        )

        expect(await vault.pendingCorridor()).to.equal(0n)
        expect(await vault.freeCorridor()).to.equal(MIN_IDRX)
        expect(await vault.quotableCorridor()).to.equal(MIN_IDRX)
        expect(await vault.lastSettledNav()).to.equal(
          stable(110n) + value(MIN_IDRX)
        )
        expect(
          await vault.balanceOf(ctx.feeRecipient.address)
        ).to.be.greaterThan(feeBefore)
        expect(
          await vault.balanceOf(ctx.protocolFeeRecipient.address)
        ).to.be.greaterThan(0n)
        const shares = (await vault.epochs(id)).shares
        await deposit.claim(id, lp2.address, lp2.address)
        expect(await vault.balanceOf(lp2.address)).to.equal(shares)
        expect(shares).to.be.greaterThan(0n)
      })

      it('settles a cash exit when the free inventory is all settlement', async function () {
        const ctx = await deployOperatorVault(config)
        const { vault, lp1, lp2, settlement } = ctx
        await seedShares(ctx, lp1, stable(100n), PRICE)
        await seedShares(ctx, lp2, stable(100n), PRICE)
        const amount = stable(30n)
        await vault.connect(lp1).requestRedeem(amount, lp1.address, lp1.address)
        const id = await closeAndSettleRedeem(ctx, undefined, PRICE)
        const balance = await settlement.balanceOf(lp1.address)
        await vault.connect(lp1).claim(id, lp1.address, lp1.address)
        expect(await settlement.balanceOf(lp1.address)).to.equal(
          balance + amount
        )
        expect(await vault.reservedSettlement()).to.equal(0n)
      })

      for (const emergency of [false, true]) {
        it(`settles ${emergency ? 'emergency' : 'attested'} in kind and pays the last claimer the whole-token residue`, async function () {
          const ctx = await deployOperatorVault(config)
          const { vault, lp1, lp2, corridor } = ctx
          await seedShares(ctx, lp1, stable(100n), PRICE)
          await seedShares(ctx, lp2, stable(100n), PRICE)
          await corridor.mint(vault.target, 1n)
          for (const lp of [lp1, lp2]) {
            await vault
              .connect(lp)
              .requestRedeem(stable(100n), lp.address, lp.address)
          }
          await vault.connect(ctx.guardian).pause()
          let id: bigint
          if (emergency) {
            id = await closeRedeem(ctx)
            await time.increase(await vault.emergencyExitTimeout())
            await vault.connect(ctx.other).settleRedeemEmergencyInKind(id)
          } else {
            id = await closeAndSettleRedeem(ctx, undefined, PRICE)
          }
          expect(await vault.reservedCorridor()).to.equal(1n)
          const first = await corridor.balanceOf(lp1.address)
          const last = await corridor.balanceOf(lp2.address)
          await vault.connect(lp1).claim(id, lp1.address, lp1.address)
          await vault.connect(lp2).claim(id, lp2.address, lp2.address)
          expect(await corridor.balanceOf(lp1.address)).to.equal(first)
          expect(await corridor.balanceOf(lp2.address)).to.equal(last + 1n)
          expect(await vault.reservedCorridor()).to.equal(0n)
          expect(await vault.reservedSettlement()).to.equal(0n)
          expect(await vault.totalSupply()).to.equal(0n)
        })
      }

      it('fills both directions through the executor and enforces the IDRX output fee floor', async function () {
        const ctx = await deployOperatorVault({
          ...config,
          realUniswapX: true,
          enableYield: true,
          minLiquidSettlement: stable(110n),
        })
        const { vault, corridor, settlement, lp1, lp2, other } = ctx
        await seedShares(ctx, lp1, stable(1_000n), PRICE)
        await seedCorridorShares(ctx, lp2, MIN_IDRX, PRICE)
        await vault.allocateIdle()

        const Executor = await ethers.getContractFactory('VaultOrderExecutor')
        const executor = await Executor.deploy(ctx.reactor, ctx.factory.target)
        const reactor = await ethers.getContractAt(
          'LimitOrderReactor',
          ctx.reactor
        )
        const Controller = await ethers.getContractFactory(
          'SellFirstFeeController'
        )
        const controller = await Controller.deploy(
          ctx.feeRecipient.address,
          feeBps
        )
        await reactor.setProtocolFeeController(controller.target)
        await corridor
          .connect(other)
          .approve(executor.target, ethers.MaxUint256)
        await settlement
          .connect(other)
          .approve(executor.target, ethers.MaxUint256)

        const threshold = (10_000n + feeBps - 1n) / feeBps
        const buyIdrx = (output: bigint) =>
          signedExecutorOrder(
            { ...ctx, executor },
            {
              inputToken: String(settlement.target),
              inputAmount: value(output),
              outputToken: String(corridor.target),
              outputAmount: output,
              taker: other.address,
            }
          )
        await corridor.mint(other.address, threshold + 1n)
        await expect(
          executor.connect(other).fill(await buyIdrx(threshold - 1n))
        )
          .to.be.revertedWithCustomError(controller, 'FeeRoundsToZero')
          .withArgs(corridor.target, threshold - 1n)
        await expect(executor.connect(other).fill(await buyIdrx(threshold)))
          .to.emit(executor, 'ExecutorFill')
          .withArgs(
            vault.target,
            other.address,
            settlement.target,
            value(threshold),
            corridor.target,
            threshold
          )
        expect(await corridor.balanceOf(ctx.feeRecipient.address)).to.equal(1n)

        const cash = stable(150n)
        const idrx = 2_777_778n
        await corridor.mint(vault.target, idrx)
        await settlement.mint(other.address, cash + (cash * feeBps) / 10_000n)
        const sellIdrx = await signedExecutorOrder(
          { ...ctx, executor },
          {
            inputToken: String(corridor.target),
            inputAmount: idrx,
            outputToken: String(settlement.target),
            outputAmount: cash,
            taker: other.address,
          }
        )
        await expect(executor.connect(other).fill(sellIdrx))
          .to.emit(executor, 'ExecutorFill')
          .withArgs(
            vault.target,
            other.address,
            corridor.target,
            idrx,
            settlement.target,
            cash
          )
        expect(await corridor.balanceOf(other.address)).to.equal(idrx)
        expect(await settlement.balanceOf(ctx.feeRecipient.address)).to.equal(
          (cash * feeBps) / 10_000n
        )
        expect(await corridor.balanceOf(executor.target)).to.equal(0n)
        expect(await settlement.balanceOf(executor.target)).to.equal(0n)
      })
    })
  }
})
