use anchor_lang::prelude::*;
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

declare_id!("GwdynvbEK3inxVbaCYgJnUhPVnNRkJZ6gtdN1dT8KfRF");

const BUCKET_SECONDS: i64 = 300;
const BUCKET_COUNT: usize = 12;

#[program]
pub mod vault_guard {
    use super::*;

    pub fn init_vault(
        ctx: Context<InitVault>,
        vault_id: u64,
        signers: [Pubkey; 3],
        hot_key: Pubkey,
    ) -> Result<()> {
        require!(
            signers[0] != signers[1] && signers[0] != signers[2] && signers[1] != signers[2],
            VaultError::DuplicateSigner
        );
        require!(
            hot_key_is_distinct(&signers, &hot_key),
            VaultError::HotKeyMatchesApprover
        );

        let vault = &mut ctx.accounts.vault;
        vault.vault_id = vault_id;
        vault.signers = signers;
        vault.hot_key = hot_key;
        vault.paused = false;
        vault.pending_count = 0;
        vault.bump = ctx.bumps.vault;
        Ok(())
    }

    pub fn set_policy(
        ctx: Context<SetPolicy>,
        window_limit: u64,
        large_threshold: u64,
    ) -> Result<()> {
        require_two_approvals(&ctx.accounts.vault, ctx.remaining_accounts)?;
        require!(large_threshold <= window_limit, VaultError::InvalidPolicy);

        let policy = &mut ctx.accounts.policy;
        policy.window_limit = window_limit;
        policy.large_threshold = large_threshold;
        policy.bump = ctx.bumps.policy;
        Ok(())
    }

    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        let vault = &ctx.accounts.vault;
        require!(!vault.paused, VaultError::Paused);
        require!(ctx.accounts.hot_key.key() == vault.hot_key, VaultError::NotHotKey);

        let mut policy = load_policy(&ctx.accounts.policy.to_account_info())?;

        require!(amount <= policy.large_threshold, VaultError::OverThreshold);

        let now = Clock::get()?.unix_timestamp;
        let cur_bucket_id = now.div_euclid(BUCKET_SECONDS);
        let cutoff = cur_bucket_id.saturating_sub(BUCKET_COUNT as i64);

        let mut used: u128 = 0;
        for i in 0..BUCKET_COUNT {
            if policy.bucket_ids[i] > cutoff {
                used = used.saturating_add(policy.buckets[i] as u128);
            }
        }

        require!(
            used.saturating_add(amount as u128) <= policy.window_limit as u128,
            VaultError::WindowLimitExceeded
        );

        let slot = cur_bucket_id.rem_euclid(BUCKET_COUNT as i64) as usize;
        if policy.bucket_ids[slot] != cur_bucket_id {
            policy.bucket_ids[slot] = cur_bucket_id;
            policy.buckets[slot] = amount;
        } else {
            policy.buckets[slot] = policy.buckets[slot]
                .checked_add(amount)
                .ok_or(VaultError::WindowLimitExceeded)?;
        }

        save_policy(&ctx.accounts.policy.to_account_info(), &policy)?;

        let expected_vault_ata = get_associated_token_address(&vault.key(), &ctx.accounts.mint.key());
        require_keys_eq!(ctx.accounts.vault_ata.key(), expected_vault_ata);

        let vault_id_bytes = vault.vault_id.to_le_bytes();
        let signer_seeds: &[&[&[u8]]] = &[&[b"vault", &vault_id_bytes, &[vault.bump]]];
        let cpi_accounts = TransferChecked {
            from: ctx.accounts.vault_ata.to_account_info(),
            mint: ctx.accounts.mint.to_account_info(),
            to: ctx.accounts.destination_ata.to_account_info(),
            authority: ctx.accounts.vault.to_account_info(),
        };
        let cpi_ctx = CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            cpi_accounts,
            signer_seeds,
        );
        token::transfer_checked(cpi_ctx, amount, ctx.accounts.mint.decimals)?;
        Ok(())
    }

    pub fn queue_withdrawal(ctx: Context<QueueWithdrawal>, amount: u64) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        require!(!vault.paused, VaultError::Paused);
        require!(ctx.accounts.hot_key.key() == vault.hot_key, VaultError::NotHotKey);

        let _policy = load_policy(&ctx.accounts.policy.to_account_info())?;

        let pending = &mut ctx.accounts.pending;
        pending.vault = vault.key();
        pending.mint = ctx.accounts.mint.key();
        pending.destination = ctx.accounts.destination.key();
        pending.amount = amount;
        pending.created_at = Clock::get()?.unix_timestamp;
        pending.executed = false;
        pending.cancelled = false;
        pending.bump = ctx.bumps.pending;

        vault.pending_count = vault.pending_count.checked_add(1).unwrap();
        Ok(())
    }

    pub fn approve_pending(ctx: Context<ApprovePending>) -> Result<()> {
        require_two_approvals(&ctx.accounts.vault, ctx.remaining_accounts)?;

        let pending = &mut ctx.accounts.pending;
        require!(!pending.executed && !pending.cancelled, VaultError::AlreadyClosed);
        pending.executed = true;

        let amount = pending.amount;
        let vault = &ctx.accounts.vault;
        let expected_vault_ata = get_associated_token_address(&vault.key(), &ctx.accounts.mint.key());
        require_keys_eq!(ctx.accounts.vault_ata.key(), expected_vault_ata);

        let vault_id_bytes = vault.vault_id.to_le_bytes();
        let signer_seeds: &[&[&[u8]]] = &[&[b"vault", &vault_id_bytes, &[vault.bump]]];
        let cpi_accounts = TransferChecked {
            from: ctx.accounts.vault_ata.to_account_info(),
            mint: ctx.accounts.mint.to_account_info(),
            to: ctx.accounts.destination_ata.to_account_info(),
            authority: ctx.accounts.vault.to_account_info(),
        };
        let cpi_ctx = CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            cpi_accounts,
            signer_seeds,
        );
        token::transfer_checked(cpi_ctx, amount, ctx.accounts.mint.decimals)?;
        Ok(())
    }

    pub fn cancel_pending(ctx: Context<CancelPending>) -> Result<()> {
        require_two_approvals(&ctx.accounts.vault, ctx.remaining_accounts)?;

        let pending = &mut ctx.accounts.pending;
        require!(!pending.executed && !pending.cancelled, VaultError::AlreadyClosed);
        pending.cancelled = true;
        Ok(())
    }

    pub fn pause(ctx: Context<Pause>) -> Result<()> {
        require!(
            ctx.accounts.vault.signers.contains(&ctx.accounts.signer.key()),
            VaultError::NotPolicySigner
        );
        ctx.accounts.vault.paused = true;
        Ok(())
    }

    pub fn unpause(ctx: Context<VaultAdmin>) -> Result<()> {
        require_two_approvals(&ctx.accounts.vault, ctx.remaining_accounts)?;
        ctx.accounts.vault.paused = false;
        Ok(())
    }

    pub fn rotate_hot_key(ctx: Context<VaultAdmin>, new_hot_key: Pubkey) -> Result<()> {
        require_two_approvals(&ctx.accounts.vault, ctx.remaining_accounts)?;
        require!(
            hot_key_is_distinct(&ctx.accounts.vault.signers, &new_hot_key),
            VaultError::HotKeyMatchesApprover
        );
        ctx.accounts.vault.hot_key = new_hot_key;
        Ok(())
    }
}

fn hot_key_is_distinct(signers: &[Pubkey; 3], hot_key: &Pubkey) -> bool {
    !signers.contains(hot_key)
}

fn require_two_approvals(vault: &Vault, remaining: &[AccountInfo]) -> Result<()> {
    let mut seen = [false; 3];
    let mut count: u8 = 0;
    for acc in remaining {
        if !acc.is_signer {
            continue;
        }
        for (i, signer) in vault.signers.iter().enumerate() {
            if acc.key() == *signer && !seen[i] {
                seen[i] = true;
                count += 1;
            }
        }
    }
    require!(count >= 2, VaultError::NotEnoughApprovals);
    Ok(())
}

fn load_policy(policy_info: &AccountInfo) -> Result<TokenPolicy> {
    if policy_info.owner != &crate::ID || policy_info.data_is_empty() {
        return err!(VaultError::PolicyMissing);
    }
    let data = policy_info.try_borrow_data()?;
    let mut slice: &[u8] = &data;
    TokenPolicy::try_deserialize(&mut slice).map_err(|_| error!(VaultError::PolicyMissing))
}

fn save_policy(policy_info: &AccountInfo, policy: &TokenPolicy) -> Result<()> {
    let mut data = policy_info.try_borrow_mut_data()?;
    let mut cursor: &mut [u8] = &mut data;
    policy.try_serialize(&mut cursor)?;
    Ok(())
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub vault_id: u64,
    pub signers: [Pubkey; 3],
    pub hot_key: Pubkey,
    pub paused: bool,
    pub pending_count: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct TokenPolicy {
    pub window_limit: u64,
    pub large_threshold: u64,
    pub buckets: [u64; 12],
    pub bucket_ids: [i64; 12],
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Pending {
    pub vault: Pubkey,
    pub mint: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
    pub created_at: i64,
    pub executed: bool,
    pub cancelled: bool,
    pub bump: u8,
}

#[derive(Accounts)]
#[instruction(vault_id: u64)]
pub struct InitVault<'info> {
    #[account(
        init,
        payer = payer,
        space = 8 + Vault::INIT_SPACE,
        seeds = [b"vault".as_ref(), &vault_id.to_le_bytes()],
        bump
    )]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetPolicy<'info> {
    #[account(
        seeds = [b"vault".as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump
    )]
    pub vault: Account<'info, Vault>,
    pub mint: Account<'info, Mint>,
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + TokenPolicy::INIT_SPACE,
        seeds = [b"policy", vault.key().as_ref(), mint.key().as_ref()],
        bump
    )]
    pub policy: Account<'info, TokenPolicy>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(
        seeds = [b"vault".as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump
    )]
    pub vault: Account<'info, Vault>,
    pub mint: Account<'info, Mint>,
    /// CHECK: verified by PDA seeds and manually deserialized in handler for PolicyMissing order
    #[account(
        mut,
        seeds = [b"policy", vault.key().as_ref(), mint.key().as_ref()],
        bump
    )]
    pub policy: UncheckedAccount<'info>,
    pub hot_key: Signer<'info>,
    /// CHECK: verified against vault ATA address in handler after policy checks, then validated by SPL Token CPI
    #[account(mut)]
    pub vault_ata: UncheckedAccount<'info>,
    /// CHECK: destination wallet owner verified by associated_token::authority on destination_ata
    pub destination: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = destination
    )]
    pub destination_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct QueueWithdrawal<'info> {
    #[account(
        mut,
        seeds = [b"vault".as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump
    )]
    pub vault: Account<'info, Vault>,
    pub mint: Account<'info, Mint>,
    /// CHECK: verified by PDA seeds and manually checked in handler for PolicyMissing order
    #[account(
        seeds = [b"policy", vault.key().as_ref(), mint.key().as_ref()],
        bump
    )]
    pub policy: UncheckedAccount<'info>,
    pub hot_key: Signer<'info>,
    /// CHECK: destination wallet owner recorded in Pending
    pub destination: UncheckedAccount<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + Pending::INIT_SPACE,
        seeds = [b"pending".as_ref(), vault.key().as_ref(), &vault.pending_count.to_le_bytes()],
        bump
    )]
    pub pending: Account<'info, Pending>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ApprovePending<'info> {
    #[account(
        seeds = [b"vault".as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump
    )]
    pub vault: Account<'info, Vault>,
    #[account(
        mut,
        has_one = vault,
        has_one = mint,
        has_one = destination
    )]
    pub pending: Account<'info, Pending>,
    pub mint: Account<'info, Mint>,
    /// CHECK: verified against vault ATA address in handler after policy checks, then validated by SPL Token CPI
    #[account(mut)]
    pub vault_ata: UncheckedAccount<'info>,
    /// CHECK: verified by has_one = destination on pending and associated_token::authority
    pub destination: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = destination
    )]
    pub destination_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CancelPending<'info> {
    #[account(
        seeds = [b"vault".as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump
    )]
    pub vault: Account<'info, Vault>,
    #[account(
        mut,
        has_one = vault
    )]
    pub pending: Account<'info, Pending>,
}

#[derive(Accounts)]
pub struct Pause<'info> {
    #[account(
        mut,
        seeds = [b"vault".as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump
    )]
    pub vault: Account<'info, Vault>,
    pub signer: Signer<'info>,
}

#[derive(Accounts)]
pub struct VaultAdmin<'info> {
    #[account(
        mut,
        seeds = [b"vault".as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump
    )]
    pub vault: Account<'info, Vault>,
}

#[error_code]
pub enum VaultError {
    #[msg("Duplicate policy signer")]
    DuplicateSigner,
    #[msg("Not enough policy signer approvals")]
    NotEnoughApprovals,
    #[msg("Invalid policy parameters")]
    InvalidPolicy,
    #[msg("Vault is paused")]
    Paused,
    #[msg("Signer is not the vault hot key")]
    NotHotKey,
    #[msg("Token policy is missing")]
    PolicyMissing,
    #[msg("Amount exceeds large withdrawal threshold")]
    OverThreshold,
    #[msg("Rolling 1-hour withdrawal limit exceeded")]
    WindowLimitExceeded,
    #[msg("Pending withdrawal is already closed")]
    AlreadyClosed,
    #[msg("Signer is not a policy signer")]
    NotPolicySigner,
    #[msg("The vault hot key must differ from every policy signer")]
    HotKeyMatchesApprover,
}
