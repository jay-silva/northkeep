# Upgrading to a V2 Vault (Delta Sync)

NorthKeep 0.33.0 introduces **Delta Sync (v2)** on Mac and iPhone. Instead of uploading and overwriting your entire encrypted vault file on every sync, Delta Sync pushes small encrypted operations, merges concurrent edits across your Mac and iPhone per entry, and enables **Shared Brains**.

Your passphrase, encryption keys, and `device.secret` stay the same. Upgrading is a one-time, one-way switch for your sync account.

## Before you upgrade

1. **Back up your vault and `device.secret`.** Copy `vault.nkv` and `device.secret` somewhere safe. Before switching your account, NorthKeep also saves an automatic `vault.nkv.pre-oplog.bak` backup on your device.
2. **Update every synced device to 0.33.0 first.**
   - **Mac:** Fully quit NorthKeep and every locally connected AI app (Claude Desktop, Claude Code, Codex, and Cursor) so no older MCP server keeps running. Install **NorthKeep 0.33.0** into Applications, then reopen NorthKeep.
   - **iPhone:** Install the **0.33.0** build from TestFlight.
   - **Important:** Once an account switches to v2, older builds (`<= 0.32.0`) pause syncing with an upgrade notice (`426 Upgrade Required`) rather than overwriting your data.

## Upgrade steps (existing v1 sync users)

1. **Sync once on v1.** Unlock your vault on your primary device (for example, your Mac) and run one normal sync so that device holds the latest v1 copy from the server. Repeat on any other synced device if you have unpushed local edits.
2. **Upgrade on ONE device only:**
   - **Mac:** Open **Settings -> Advanced -> Server addresses -> Sync version** and click **Use the newer sync**.
   - **iPhone:** Open **Settings -> Sync** and tap **Upgrade to Delta Sync (v2)**.
   NorthKeep uploads your encrypted Schema 1.0 genesis snapshot and switches your sync account to v2.
3. **Wake your iPhone.** Open NorthKeep on it, unlock your vault, and tap **Sync now**. That device detects the v2 upgrade automatically, downloads the genesis snapshot, reconciles any unpushed local changes, and shows **Sync protocol: Delta Sync (v2)**.
   A second Mac that already syncs does not switch by itself. Write to support@northkeep.ai before you upgrade.
4. **Refresh connected AI apps (Mac).** Reopen your AI apps, update the project note under **Apps** if it says the note has changed (or run `northkeep contract install all`), and confirm your connected app sees the new Living Pages tools: `brain_brief`, `page_list`, `page_get`, and `page_update`.

## New vaults and fresh devices

- **New vaults** created in NorthKeep 0.33.0 already start on Schema 1.0. After turning on Your devices under Settings, open **Settings -> Advanced -> Server addresses -> Sync version** and click **Use the newer sync** to enable v2 for your sync account.
- **Adding an iPhone:** link it with the QR code under **Settings -> Your devices -> Add my iPhone**, then enter your passphrase.
- **Adding another Mac:** copy both `vault.nkv` and `device.secret` into `~/.northkeep` on the new Mac before you set up NorthKeep there, unlock with the same passphrase, choose **Turn on** under **Settings -> Your devices**, and sync. A vault created separately on the new Mac cannot join, even with the same `device.secret` and passphrase.
