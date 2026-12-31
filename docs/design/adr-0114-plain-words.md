# Design record for ADR 0114: exact words and rules

Draft 2026-12-30. The short decision is ADR 0114.

## Context
Jay wants every screen usable without instruction. Shorter text must not hide a risk, and no safeguard may weaken.

## Decision
- D1, words: "passphrase" becomes "password", "device secret" and "recovery secret" become "recovery key", "scope" becomes "folder", on the connect page too. Only the words change: same key, files and rules. Folders whose friendly names match show their full names.
- D2, always on screen, never behind a tap:
  - Choosing a password: we can't reset it.
  - Recovery key: we have no copy. Anyone who finds it can read and change shared folders and delete the online copy; with the password they can read everything. It does not contain the memories. Another Mac also needs the memory file, named on screen as `vault.nkv` with the way to find it, because the Mac app has no step for opening an existing vault.
  - "Your other devices keep a copy" shows only when a second device is known. If the app cannot tell, it does not say so.
  - Sharing a folder: its memories are copied to our server; apps you connect can read all of it, now and later; our server unlocks it briefly to answer them; it applies on all your devices; anything an app was waiting to add comes in.
  - The folder list: a project that a web or phone app starts is shared from the beginning.
  - The code: type it only on the NorthKeep page your app opens.
- D3, behind one tap: what the server always sees (folder names, counts, sizes, times), and how it stores shared folders.
- D4, turning sharing off asks first and says the server's copy is deleted, on all devices, and that an app may keep what it already read.
- D5, Mac recovery key: Save writes the exact `device.secret` file into its own new folder in Downloads, readable only by the person's account, and never replaces an earlier one; Print opens the system print window. (The Mac window has no save panel for the page, so the place is fixed and named on screen.) Each asks for the password first. The key is never sent to a page address, a log or the clipboard. Saving or printing does not count as a backup: the person must tick that a copy is kept somewhere else.
- D6, iPhone recovery key: today's Face ID or passcode check, hiding in the background and clipboard clearing all stay, and so does the sentence that the clipboard is cleared after about a minute.
- D7, Review: changed words are computed on the device from the exact texts, title, folder, kind and sources, never from the app's description. Every changed part shows. A hidden or look-alike character is named and marked at its place ("a hidden character here", "this a is not the usual letter a"), because two full versions can look identical. A change that cannot be shown opens both full versions and says so. Cut text holds Yes until opened. Forgetting and answers show their full text. Approving stays tied to the exact text shown.
- D8: every confirmation, hold and undo that exists today stays.

## Consequences
- Easier: a new person can finish setup without help.
- Harder: warnings now live in fewer words, so each one is pinned by a test.
- Weaker: details in D3 take one tap to reach. A saved key file is one more thing that can be stolen; alone it does what D2 says.
- Ready when each D2 sentence is seen on both devices, SPEC/security-model.md is corrected, a saved key and memory file open on a second Mac home, the key opens a test copy on an iPhone, and a two-part change shows both parts.

## Rejected
- Hiding the sharing warning behind a tap: it can't be undone by reading later.
- Letting people skip the recovery key: losing it is final.

## What leaves the machine
Nothing new. Printing hands the key to the person's own printer, at their request.

## First review, 2026-12-30: NOT CLEARED
Run against the code by a fresh reviewer; saved with its scripts.
- Kill shot: the key alone reads shared folders, because the connecting credential comes from the key and nothing else (packages/sync/src/creds.ts, POST /pair/start). The screen now says so. Jay chose on 2026-12-30 to say it plainly on screen and correct the security page now; requiring the password to connect gets its own design. SPEC/security-model.md says a stolen key "yields nothing"; that is false and is corrected with this change.
- Wounds, all taken into the ADR: title and source changes and look-alike characters (D7), the turn-off confirmation (D4), held app changes (D2), the saved-elsewhere tick and one working file format (D5), folders with the same shown name (D1).
- To build for D5: the Mac window needs its own save and print support; today's page download may do nothing there. Check the Export button too.


## Recheck, 2026-12-30: CLEARED WITH WOUNDS
The kill shot is closed. The recheck ran the key alone against the connector code and could add to and delete a shared folder; by reading, it can also close the online account. Taken in: the wider warning (D2), look-alike characters are named, not only shown (D7), the second Mac's memory file (D2, D5), no "your devices keep a copy" with one device (D2), and this record now matches the ADR (D1, D2, D5, D7).
Second recheck, same day: CLEARED WITH WOUNDS. Every earlier point closed. Its two new points are taken in: the security docs say someone with the key can download a synced vault and guess at the password without limit, and the memory file is named on screen, since the readable copy from Save a copy will not do.
Left for its own design: a Mac setup step for opening an existing vault, and requiring the password before a new app can connect.

## Built key code, 2026-12-30: CLEARED WITH WOUNDS, fixed
A fresh reviewer attacked the built recovery key page and setup. The gate held: no token, wrong password, locked vault, planted links and swapped files all gave nothing. Five wounds, each now fixed with a test or a click-through:
- The page sent people to Your devices for `vault.nkv`, which did not always show it. The key page now shows the file's full location itself.
- Cancel during Save did not stop the save. Cancel now waits for the answer, and a finished save always says so.
- Save and Print could finish just after the vault locked. The lock is checked again after the password.
- A printed key typed back in with its spaces was refused on a computer. Spaces and line breaks are now ignored, and the printed page says which file to make and where.
- A busy vault file was reported as a wrong password. It now says another app is using it.
Mac printing was run once in the real window by the builder: the system print sheet showed only the key page.

## Recheck of the built key code, and the sharing and connecting screens, 2026-12-30: CLEARED WITH WOUNDS, fixed
All five key wounds are closed, with no regression. Every D2 line shows without a tap. Three new wounds in the sharing screens, each fixed:
- "Keep private" stayed on while the share was already under way, and the folder was shared anyway. While a request runs, every button and Escape are off.
- In Share several, a private folder could show the same name as one already shared. Names are now compared with every folder, and a name made only of dashes shows as it is.
- "We'll never ask you for it" was untrue on the page that asks for the code. It now says we never ask by email, text or phone.
Also taken in: real names are left alone when words are swapped, a missing plan offers Subscribe, a late code cannot appear under another app, and the server's view of sizes is stated.
Accepted: a code or printed key stays on the page until its next request when another app locks the vault.

## Built iPhone pages, 2026-12-30: CLEARED WITH WOUNDS, fixed
A fresh reviewer attacked the iPhone setup, key, sharing and connecting pages. The share stamp matched the Mac's through three rounds of both devices syncing, the key stayed hidden unless the phone's own check passed, and no warning was lost. Four wounds and a scar, each fixed:
- Pressing Back while a folder was being sent let the late answer close the next page. It now closes only itself.
- People who already share with others had no pointer to removing someone. Both apps now give the command. Someone who joined a folder still cannot leave it; KNOWN-LIMITS says so.
- After deleting the online copy, the page said it was gone while erasing was still under way. It now says it is off, with each server's progress below. The Mac says the same.
- Opening a saved copy while locked said "Your copy is open." It now goes to the password page.
- Send again vanished after a failed retry. It stays.
Accepted: a phone with no saved server looks for the online copy on ours when the person taps Get my memories. Someone running their own server sets it first in Settings, Advanced, Server addresses.
Recheck, same day: four closed, one open. The command the apps now point to could not be finished, because nothing listed the member ids, and a wrong id was reported as success while nobody was removed. The list now shows full folder ids, and a wrong id removes nobody, says so, and lists the ids that are there. An end-to-end test covers it.
