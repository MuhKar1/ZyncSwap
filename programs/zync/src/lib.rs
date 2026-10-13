use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, CloseAccount, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("A6wmarjjZdZhAJgQXusJvmYPPXWSs3nf9drq2Qa4nR9p");

/// P2P Escrow swap supporting both classic SPL Token and Token-2022.
///
/// Lifecycle: create_trade -> (accept_trade | cancel_trade).
/// Both terminal instructions close the vault and the trade account, so an
/// open trade is simply "a Trade account exists". Finished trades are only
/// visible through events / transaction logs.
#[program]
pub mod zync {
    use super::*;

    pub fn create_trade(
        ctx: Context<CreateTrade>,
        trade_id: u64,
        offered_amount: u64,
        requested_amount: u64,
    ) -> Result<()> {
        require!(offered_amount > 0, SwapError::ZeroAmount);
        require!(requested_amount > 0, SwapError::ZeroAmount);
        require!(
            ctx.accounts.offered_mint.key() != ctx.accounts.requested_mint.key(),
            SwapError::SameMint
        );

        let trade_key = ctx.accounts.trade.key();
        let maker_key = ctx.accounts.maker.key();
        let offered_mint = ctx.accounts.offered_mint.key();
        let requested_mint = ctx.accounts.requested_mint.key();

        {
            let trade = &mut ctx.accounts.trade;
            trade.maker = maker_key;
            trade.trade_id = trade_id;
            trade.offered_mint = offered_mint;
            trade.requested_mint = requested_mint;
            trade.requested_amount = requested_amount;
            trade.bump = ctx.bumps.trade;
        }

        // Maker funds the escrow vault using transfer_checked for Token-2022 compliance.
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.maker_offered_tokens.to_account_info(),
                    mint: ctx.accounts.offered_mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.maker.to_account_info(),
                },
            ),
            offered_amount,
            ctx.accounts.offered_mint.decimals,
        )?;

        emit!(TradeCreated {
            trade: trade_key,
            maker: maker_key,
            trade_id,
            offered_mint,
            requested_mint,
            offered_amount,
            requested_amount,
        });

        Ok(())
    }

    pub fn accept_trade(ctx: Context<AcceptTrade>) -> Result<()> {
        let trade_key = ctx.accounts.trade.key();
        let maker_key = ctx.accounts.trade.maker;
        let taker_key = ctx.accounts.taker.key();
        let requested_amount = ctx.accounts.trade.requested_amount;
        let trade_id_bytes = ctx.accounts.trade.trade_id.to_le_bytes();
        let bump = [ctx.accounts.trade.bump];

        require!(taker_key != maker_key, SwapError::MakerCannotAccept);

        // 1. Taker pays the maker in the exact requested mint
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.taker_requested_tokens.to_account_info(),
                    mint: ctx.accounts.requested_mint.to_account_info(),
                    to: ctx.accounts.maker_requested_tokens.to_account_info(),
                    authority: ctx.accounts.taker.to_account_info(),
                },
            ),
            requested_amount,
            ctx.accounts.requested_mint.decimals,
        )?;

        // 2. The trade PDA signs the release of the escrowed tokens.
        let signer_seeds: &[&[u8]] = &[
            b"trade",
            maker_key.as_ref(),
            trade_id_bytes.as_ref(),
            bump.as_ref(),
        ];
        let signer = &[signer_seeds];

        // Release the ENTIRE vault balance (includes unsolicited donations/dust).
        let released_amount = ctx.accounts.vault.amount;

        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.offered_mint.to_account_info(),
                    to: ctx.accounts.taker_offered_tokens.to_account_info(),
                    authority: ctx.accounts.trade.to_account_info(),
                },
                signer,
            ),
            released_amount,
            ctx.accounts.offered_mint.decimals,
        )?;

        // 3. Close the empty vault; rent goes back to the maker.
        token_interface::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            CloseAccount {
                account: ctx.accounts.vault.to_account_info(),
                destination: ctx.accounts.maker.to_account_info(),
                authority: ctx.accounts.trade.to_account_info(),
            },
            signer,
        ))?;

        emit!(TradeCompleted {
            trade: trade_key,
            maker: maker_key,
            taker: taker_key,
            offered_mint: ctx.accounts.trade.offered_mint,
            requested_mint: ctx.accounts.trade.requested_mint,
            requested_amount,
            released_amount,
        });

        Ok(())
    }

    pub fn cancel_trade(ctx: Context<CancelTrade>) -> Result<()> {
        let trade_key = ctx.accounts.trade.key();
        let maker_key = ctx.accounts.trade.maker;
        let trade_id_bytes = ctx.accounts.trade.trade_id.to_le_bytes();
        let bump = [ctx.accounts.trade.bump];

        let signer_seeds: &[&[u8]] = &[
            b"trade",
            maker_key.as_ref(),
            trade_id_bytes.as_ref(),
            bump.as_ref(),
        ];
        let signer = &[signer_seeds];

        // Refund the ENTIRE vault balance, including donations.
        let refunded_amount = ctx.accounts.vault.amount;

        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.offered_mint.to_account_info(),
                    to: ctx.accounts.maker_offered_tokens.to_account_info(),
                    authority: ctx.accounts.trade.to_account_info(),
                },
                signer,
            ),
            refunded_amount,
            ctx.accounts.offered_mint.decimals,
        )?;

        token_interface::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            CloseAccount {
                account: ctx.accounts.vault.to_account_info(),
                destination: ctx.accounts.maker.to_account_info(),
                authority: ctx.accounts.trade.to_account_info(),
            },
            signer,
        ))?;

        emit!(TradeCancelled {
            trade: trade_key,
            maker: maker_key,
            refunded_amount,
        });

        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(trade_id: u64)]
pub struct CreateTrade<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,

    #[account(
        init,
        payer = maker,
        space = 8 + Trade::INIT_SPACE,
        seeds = [b"trade", maker.key().as_ref(), &trade_id.to_le_bytes()],
        bump
    )]
    pub trade: Account<'info, Trade>,

    #[account(mint::token_program = token_program)]
    pub offered_mint: InterfaceAccount<'info, Mint>,

    #[account(mint::token_program = token_program)]
    pub requested_mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        token::token_program = token_program,
        constraint = maker_offered_tokens.owner == maker.key()
            @ SwapError::InvalidTokenOwner,
        constraint = maker_offered_tokens.mint == offered_mint.key()
            @ SwapError::InvalidMint
    )]
    pub maker_offered_tokens: InterfaceAccount<'info, TokenAccount>,

    #[account(
        init,
        payer = maker,
        seeds = [b"vault", trade.key().as_ref()],
        bump,
        token::mint = offered_mint,
        token::authority = trade,
        token::token_program = token_program
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AcceptTrade<'info> {
    #[account(mut)]
    pub taker: Signer<'info>,

    /// CHECK: Pinned to the maker stored in the trade account. Receives rent
    /// from the closed trade and vault accounts.
    #[account(mut, address = trade.maker @ SwapError::InvalidMaker)]
    pub maker: UncheckedAccount<'info>,

    // Boxed to prevent stack offset overflow
    #[account(
        mut,
        seeds = [b"trade", trade.maker.as_ref(), &trade.trade_id.to_le_bytes()],
        bump = trade.bump,
        close = maker
    )]
    pub trade: Box<Account<'info, Trade>>,

    #[account(
        mut,
        seeds = [b"vault", trade.key().as_ref()],
        bump,
        token::mint = offered_mint,
        token::authority = trade,
        token::token_program = token_program
    )]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        address = trade.offered_mint @ SwapError::InvalidMint,
        mint::token_program = token_program
    )]
    pub offered_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        address = trade.requested_mint @ SwapError::InvalidMint,
        mint::token_program = token_program
    )]
    pub requested_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        token::token_program = token_program,
        constraint = taker_requested_tokens.owner == taker.key()
            @ SwapError::InvalidTokenOwner,
        constraint = taker_requested_tokens.mint == requested_mint.key()
            @ SwapError::InvalidMint
    )]
    pub taker_requested_tokens: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::token_program = token_program,
        constraint = maker_requested_tokens.owner == maker.key()
            @ SwapError::InvalidTokenOwner,
        constraint = maker_requested_tokens.mint == requested_mint.key()
            @ SwapError::InvalidMint
    )]
    pub maker_requested_tokens: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::token_program = token_program,
        constraint = taker_offered_tokens.owner == taker.key()
            @ SwapError::InvalidTokenOwner,
        constraint = taker_offered_tokens.mint == offered_mint.key()
            @ SwapError::InvalidMint
    )]
    pub taker_offered_tokens: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct CancelTrade<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,

    #[account(
        mut,
        seeds = [b"trade", trade.maker.as_ref(), &trade.trade_id.to_le_bytes()],
        bump = trade.bump,
        has_one = maker @ SwapError::InvalidMaker,
        close = maker
    )]
    pub trade: Account<'info, Trade>,

    #[account(
        mut,
        seeds = [b"vault", trade.key().as_ref()],
        bump,
        token::mint = offered_mint,
        token::authority = trade,
        token::token_program = token_program
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    #[account(
        address = trade.offered_mint @ SwapError::InvalidMint,
        mint::token_program = token_program
    )]
    pub offered_mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        token::token_program = token_program,
        constraint = maker_offered_tokens.owner == maker.key()
            @ SwapError::InvalidTokenOwner,
        constraint = maker_offered_tokens.mint == offered_mint.key()
            @ SwapError::InvalidMint
    )]
    pub maker_offered_tokens: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[account]
#[derive(InitSpace)]
pub struct Trade {
    pub maker: Pubkey,
    pub trade_id: u64,
    pub offered_mint: Pubkey,
    pub requested_mint: Pubkey,
    pub requested_amount: u64,
    pub bump: u8,
}

#[event]
pub struct TradeCreated {
    pub trade: Pubkey,
    pub maker: Pubkey,
    pub trade_id: u64,
    pub offered_mint: Pubkey,
    pub requested_mint: Pubkey,
    pub offered_amount: u64,
    pub requested_amount: u64,
}

#[event]
pub struct TradeCompleted {
    pub trade: Pubkey,
    pub maker: Pubkey,
    pub taker: Pubkey,
    pub offered_mint: Pubkey,
    pub requested_mint: Pubkey,
    pub requested_amount: u64,
    pub released_amount: u64,
}

#[event]
pub struct TradeCancelled {
    pub trade: Pubkey,
    pub maker: Pubkey,
    pub refunded_amount: u64,
}

#[error_code]
pub enum SwapError {
    #[msg("Trade amounts must be greater than zero")]
    ZeroAmount,
    #[msg("Offered and requested token mints must differ")]
    SameMint,
    #[msg("Maker cannot accept their own trade")]
    MakerCannotAccept,
    #[msg("Invalid token account owner")]
    InvalidTokenOwner,
    #[msg("Invalid token mint")]
    InvalidMint,
    #[msg("Invalid maker account")]
    InvalidMaker,
}