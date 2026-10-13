import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Zync } from "../target/types/zync";
import {
  createMint,
  createAccount,
  mintTo,
  getAccount,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import { expect } from "chai";

describe("zync exhaustive tests", () => {
  // Configure the client to use the local cluster.
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.zync as Program<Zync>;

  // Keypairs & Accounts
  const maker = Keypair.generate();
  const taker = Keypair.generate();
  const attacker = Keypair.generate();

  let offeredMint: PublicKey;
  let requestedMint: PublicKey;
  let fakeMint: PublicKey;

  let makerOfferedTokenAccount: PublicKey;
  let makerRequestedTokenAccount: PublicKey;

  let takerOfferedTokenAccount: PublicKey;
  let takerRequestedTokenAccount: PublicKey;

  let attackerTokenAccount: PublicKey;

  // Test parameters
  const initialMintAmount = 1_000_000_000n; // 1000 tokens (decimals = 6)
  const offeredAmount = new anchor.BN(100_000_000); // 100 tokens
  const requestedAmount = new anchor.BN(200_000_000); // 200 tokens

  // Helper to derive Trade PDA
  const getTradePDA = (makerKey: PublicKey, tradeId: anchor.BN) => {
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from("trade"),
        makerKey.toBuffer(),
        tradeId.toArrayLike(Buffer, "le", 8),
      ],
      program.programId
    );
  };

  // Helper to derive Vault PDA
  const getVaultPDA = (tradePDA: PublicKey) => {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), tradePDA.toBuffer()],
      program.programId
    );
  };

  before(async () => {
    // 1. Airdrop SOL to Maker, Taker, and Attacker
    const airdropPromises = [maker, taker, attacker].map(async (kp) => {
      const sig = await provider.connection.requestAirdrop(
        kp.publicKey,
        5 * LAMPORTS_PER_SOL
      );
      await provider.connection.confirmTransaction(sig);
    });
    await Promise.all(airdropPromises);

    // 2. Create Mints
    offeredMint = await createMint(
      provider.connection,
      maker,
      maker.publicKey,
      null,
      6
    );
    requestedMint = await createMint(
      provider.connection,
      taker,
      taker.publicKey,
      null,
      6
    );
    fakeMint = await createMint(
      provider.connection,
      attacker,
      attacker.publicKey,
      null,
      6
    );

    // 3. Create Token Accounts
    makerOfferedTokenAccount = await createAccount(
      provider.connection,
      maker,
      offeredMint,
      maker.publicKey
    );
    makerRequestedTokenAccount = await createAccount(
      provider.connection,
      maker,
      requestedMint,
      maker.publicKey
    );

    takerOfferedTokenAccount = await createAccount(
      provider.connection,
      taker,
      offeredMint,
      taker.publicKey
    );
    takerRequestedTokenAccount = await createAccount(
      provider.connection,
      taker,
      requestedMint,
      taker.publicKey
    );

    attackerTokenAccount = await createAccount(
      provider.connection,
      attacker,
      fakeMint,
      attacker.publicKey
    );

    // 4. Mint tokens to participants
    await mintTo(
      provider.connection,
      maker,
      offeredMint,
      makerOfferedTokenAccount,
      maker.publicKey,
      initialMintAmount
    );
    await mintTo(
      provider.connection,
      taker,
      requestedMint,
      takerRequestedTokenAccount,
      taker.publicKey,
      initialMintAmount
    );
    await mintTo(
      provider.connection,
      attacker,
      fakeMint,
      attackerTokenAccount,
      attacker.publicKey,
      initialMintAmount
    );
  });

  // =========================================================================
  // 1. HAPPY PATH TESTS
  // =========================================================================

  describe("Happy Path Execution", () => {
    const tradeId = new anchor.BN(1);
    const [tradePDA] = getTradePDA(maker.publicKey, tradeId);
    const [vaultPDA] = getVaultPDA(tradePDA);

    it("Creates a trade successfully", async () => {
      const makerOfferedBalBefore = (
        await getAccount(provider.connection, makerOfferedTokenAccount)
      ).amount;

      await program.methods
        .createTrade(tradeId, offeredAmount, requestedAmount)
        .accountsStrict({
          maker: maker.publicKey,
          trade: tradePDA,
          offeredMint: offeredMint,
          requestedMint: requestedMint,
          makerOfferedTokens: makerOfferedTokenAccount,
          vault: vaultPDA,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([maker])
        .rpc();

      // Verify trade account state
      const tradeAccount = await program.account.trade.fetch(tradePDA);
      expect(tradeAccount.maker.toBase58()).to.equal(
        maker.publicKey.toBase58()
      );
      expect(tradeAccount.tradeId.toString()).to.equal(tradeId.toString());
      expect(tradeAccount.offeredMint.toBase58()).to.equal(
        offeredMint.toBase58()
      );
      expect(tradeAccount.requestedMint.toBase58()).to.equal(
        requestedMint.toBase58()
      );
      expect(tradeAccount.requestedAmount.toString()).to.equal(
        requestedAmount.toString()
      );

      // Verify token balances
      const makerOfferedBalAfter = (
        await getAccount(provider.connection, makerOfferedTokenAccount)
      ).amount;
      const vaultBal = (await getAccount(provider.connection, vaultPDA))
        .amount;

      expect(makerOfferedBalBefore - makerOfferedBalAfter).to.equal(
        BigInt(offeredAmount.toString())
      );
      expect(vaultBal).to.equal(BigInt(offeredAmount.toString()));
    });

    it("Accepts a trade successfully and closes vault/trade accounts", async () => {
      const takerRequestedBalBefore = (
        await getAccount(provider.connection, takerRequestedTokenAccount)
      ).amount;
      const makerRequestedBalBefore = (
        await getAccount(provider.connection, makerRequestedTokenAccount)
      ).amount;
      const takerOfferedBalBefore = (
        await getAccount(provider.connection, takerOfferedTokenAccount)
      ).amount;

      await program.methods
        .acceptTrade()
        .accountsStrict({
          taker: taker.publicKey,
          maker: maker.publicKey,
          trade: tradePDA,
          vault: vaultPDA,
          offeredMint: offeredMint,
          requestedMint: requestedMint,
          takerRequestedTokens: takerRequestedTokenAccount,
          makerRequestedTokens: makerRequestedTokenAccount,
          takerOfferedTokens: takerOfferedTokenAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([taker])
        .rpc();

      // Check balances transferred
      const takerRequestedBalAfter = (
        await getAccount(provider.connection, takerRequestedTokenAccount)
      ).amount;
      const makerRequestedBalAfter = (
        await getAccount(provider.connection, makerRequestedTokenAccount)
      ).amount;
      const takerOfferedBalAfter = (
        await getAccount(provider.connection, takerOfferedTokenAccount)
      ).amount;

      expect(takerRequestedBalBefore - takerRequestedBalAfter).to.equal(
        BigInt(requestedAmount.toString())
      );
      expect(makerRequestedBalAfter - makerRequestedBalBefore).to.equal(
        BigInt(requestedAmount.toString())
      );
      expect(takerOfferedBalAfter - takerOfferedBalBefore).to.equal(
        BigInt(offeredAmount.toString())
      );

      // Verify Trade & Vault accounts were closed
      const tradeInfo = await provider.connection.getAccountInfo(tradePDA);
      const vaultInfo = await provider.connection.getAccountInfo(vaultPDA);
      expect(tradeInfo).to.be.null;
      expect(vaultInfo).to.be.null;
    });

    it("Cancels a trade successfully and refunds maker", async () => {
      const cancelTradeId = new anchor.BN(2);
      const [cancelTradePDA] = getTradePDA(maker.publicKey, cancelTradeId);
      const [cancelVaultPDA] = getVaultPDA(cancelTradePDA);

      // Create trade to cancel
      await program.methods
        .createTrade(cancelTradeId, offeredAmount, requestedAmount)
        .accountsStrict({
          maker: maker.publicKey,
          trade: cancelTradePDA,
          offeredMint: offeredMint,
          requestedMint: requestedMint,
          makerOfferedTokens: makerOfferedTokenAccount,
          vault: cancelVaultPDA,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([maker])
        .rpc();

      const makerBalBefore = (
        await getAccount(provider.connection, makerOfferedTokenAccount)
      ).amount;

      // Cancel trade
      await program.methods
        .cancelTrade()
        .accountsStrict({
          maker: maker.publicKey,
          trade: cancelTradePDA,
          vault: cancelVaultPDA,
          offeredMint: offeredMint,
          makerOfferedTokens: makerOfferedTokenAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([maker])
        .rpc();

      const makerBalAfter = (
        await getAccount(provider.connection, makerOfferedTokenAccount)
      ).amount;
      expect(makerBalAfter - makerBalBefore).to.equal(
        BigInt(offeredAmount.toString())
      );

      // Verify closed
      const tradeInfo = await provider.connection.getAccountInfo(
        cancelTradePDA
      );
      expect(tradeInfo).to.be.null;
    });

    it("Handles dust / unsolicited deposits and sweeps full balance on completion", async () => {
      const dustTradeId = new anchor.BN(3);
      const [dustTradePDA] = getTradePDA(maker.publicKey, dustTradeId);
      const [dustVaultPDA] = getVaultPDA(dustTradePDA);

      // 1. Create Trade
      await program.methods
        .createTrade(dustTradeId, offeredAmount, requestedAmount)
        .accountsStrict({
          maker: maker.publicKey,
          trade: dustTradePDA,
          offeredMint: offeredMint,
          requestedMint: requestedMint,
          makerOfferedTokens: makerOfferedTokenAccount,
          vault: dustVaultPDA,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([maker])
        .rpc();

      // 2. Unsolicited dust deposit directly into vault
      const dustAmount = 500n;
      await mintTo(
        provider.connection,
        maker,
        offeredMint,
        dustVaultPDA,
        maker.publicKey,
        dustAmount
      );

      const vaultBalWithDust = (
        await getAccount(provider.connection, dustVaultPDA)
      ).amount;
      expect(vaultBalWithDust).to.equal(
        BigInt(offeredAmount.toString()) + dustAmount
      );

      // 3. Accept trade should succeed without bricking close_account
      const takerOfferedBalBefore = (
        await getAccount(provider.connection, takerOfferedTokenAccount)
      ).amount;

      await program.methods
        .acceptTrade()
        .accountsStrict({
          taker: taker.publicKey,
          maker: maker.publicKey,
          trade: dustTradePDA,
          vault: dustVaultPDA,
          offeredMint: offeredMint,
          requestedMint: requestedMint,
          takerRequestedTokens: takerRequestedTokenAccount,
          makerRequestedTokens: makerRequestedTokenAccount,
          takerOfferedTokens: takerOfferedTokenAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([taker])
        .rpc();

      const takerOfferedBalAfter = (
        await getAccount(provider.connection, takerOfferedTokenAccount)
      ).amount;

      // Check taker received original offered amount + dust
      expect(takerOfferedBalAfter - takerOfferedBalBefore).to.equal(
        BigInt(offeredAmount.toString()) + dustAmount
      );
    });
  });

  // =========================================================================
  // 2. ADVERSARIAL & FAILURE PATH TESTS
  // =========================================================================

  describe("Adversarial Checks & Validation Guardrails", () => {
    it("Fails when offered_amount is zero", async () => {
      const id = new anchor.BN(100);
      const [pda] = getTradePDA(maker.publicKey, id);
      const [vault] = getVaultPDA(pda);

      try {
        await program.methods
          .createTrade(id, new anchor.BN(0), requestedAmount)
          .accountsStrict({
            maker: maker.publicKey,
            trade: pda,
            offeredMint: offeredMint,
            requestedMint: requestedMint,
            makerOfferedTokens: makerOfferedTokenAccount,
            vault: vault,
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([maker])
          .rpc();
        expect.fail("Expected ZeroAmount error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("ZeroAmount");
      }
    });

    it("Fails when offered and requested mints are identical", async () => {
      const id = new anchor.BN(101);
      const [pda] = getTradePDA(maker.publicKey, id);
      const [vault] = getVaultPDA(pda);

      try {
        await program.methods
          .createTrade(id, offeredAmount, requestedAmount)
          .accountsStrict({
            maker: maker.publicKey,
            trade: pda,
            offeredMint: offeredMint,
            requestedMint: offeredMint, // Same mint
            makerOfferedTokens: makerOfferedTokenAccount,
            vault: vault,
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([maker])
          .rpc();
        expect.fail("Expected SameMint error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("SameMint");
      }
    });

    it("Fails when maker tries to accept their own trade (duplicate account)", async () => {
      const selfTradeId = new anchor.BN(102);
      const [selfPDA] = getTradePDA(maker.publicKey, selfTradeId);
      const [selfVault] = getVaultPDA(selfPDA);

      // Create trade
      await program.methods
        .createTrade(selfTradeId, offeredAmount, requestedAmount)
        .accountsStrict({
          maker: maker.publicKey,
          trade: selfPDA,
          offeredMint: offeredMint,
          requestedMint: requestedMint,
          makerOfferedTokens: makerOfferedTokenAccount,
          vault: selfVault,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([maker])
        .rpc();

      // Accepting your own trade reuses the maker key as both the signer
      // `taker` and the mutable `maker` rent recipient. Anchor rejects the
      // duplicate mutable account before `accept_trade` runs, so the
      // `MakerCannotAccept` require! is unreachable via the normal client.
      try {
        await program.methods
          .acceptTrade()
          .accountsStrict({
            taker: maker.publicKey, // Maker acting as taker
            maker: maker.publicKey,
            trade: selfPDA,
            vault: selfVault,
            offeredMint: offeredMint,
            requestedMint: requestedMint,
            takerRequestedTokens: makerRequestedTokenAccount,
            makerRequestedTokens: makerRequestedTokenAccount,
            takerOfferedTokens: makerOfferedTokenAccount,
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .signers([maker])
          .rpc();
        expect.fail("Expected ConstraintDuplicateMutableAccount error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal(
          "ConstraintDuplicateMutableAccount"
        );
      }
    });

    it("Fails when non-maker tries to cancel a trade", async () => {
      const cancelId = new anchor.BN(103);
      const [pda] = getTradePDA(maker.publicKey, cancelId);
      const [vault] = getVaultPDA(pda);

      await program.methods
        .createTrade(cancelId, offeredAmount, requestedAmount)
        .accountsStrict({
          maker: maker.publicKey,
          trade: pda,
          offeredMint: offeredMint,
          requestedMint: requestedMint,
          makerOfferedTokens: makerOfferedTokenAccount,
          vault: vault,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([maker])
        .rpc();

      // Attacker tries to cancel maker's trade
      try {
        await program.methods
          .cancelTrade()
          .accountsStrict({
            maker: attacker.publicKey,
            trade: pda,
            vault: vault,
            offeredMint: offeredMint,
            makerOfferedTokens: attackerTokenAccount,
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .signers([attacker])
          .rpc();
        expect.fail("Expected constraint error");
      } catch (err: any) {
        expect(err).to.exist;
      }
    });

    it("Fails when taker provides fake/substituted token mints during accept", async () => {
      const fakeTradeId = new anchor.BN(104);
      const [pda] = getTradePDA(maker.publicKey, fakeTradeId);
      const [vault] = getVaultPDA(pda);

      await program.methods
        .createTrade(fakeTradeId, offeredAmount, requestedAmount)
        .accountsStrict({
          maker: maker.publicKey,
          trade: pda,
          offeredMint: offeredMint,
          requestedMint: requestedMint,
          makerOfferedTokens: makerOfferedTokenAccount,
          vault: vault,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([maker])
        .rpc();

      // Taker attempts to pay in fakeMint instead of requestedMint
      try {
        await program.methods
          .acceptTrade()
          .accountsStrict({
            taker: attacker.publicKey,
            maker: maker.publicKey,
            trade: pda,
            vault: vault,
            offeredMint: offeredMint,
            requestedMint: fakeMint, // Wrong mint passed
            takerRequestedTokens: attackerTokenAccount,
            makerRequestedTokens: makerRequestedTokenAccount,
            takerOfferedTokens: takerOfferedTokenAccount,
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .signers([attacker])
          .rpc();
        expect.fail("Expected InvalidMint address constraint error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidMint");
      }
    });
  });
});