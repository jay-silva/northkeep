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
Second recheck, same day: all three closed. One low wound, fixed: Subscribe did nothing for someone who had not set up Your devices. It now says so and opens that page.
Accepted: a code or printed key stays on the page until its next request when another app locks the vault.

## Built Review screen, 2026-12-30: CLEARED WITH WOUNDS, fixed
A fresh reviewer attacked the changed-words view through a real app connection, the Mac page and the phone's shared code. Yes never saved text other than what was on screen. Seven wounds, each now fixed with a test:
- A joiner or emoji mark after a digit was not named. They now pass only inside a real emoji.
- Strike marks on each letter made added words look removed. A mark drawn over a letter is now named and not drawn.
- An app's words could close their quotes and pose as NorthKeep's. Its name, title, reason and source names now sit in quotes they cannot close.
- Two memories that start the same drew the same source note. The words that set them apart now follow, with a number.
- The card did not say reliably where the text goes. It now names the summary and folder from the address, on every card, with the folder's full name when another could be drawn the same.
- A replacement suggestion could appear under the pointer. The one being read keeps its place; if it goes, the card says so and waits.
- Many waiting suggestions stalled the Mac. Only the one on screen is compared.
Recheck by the same reviewer: four closed, two reopened with other characters, three smaller problems. Each now fixed:
- Other quote look-alikes still closed the quotes. Only letters, digits, emoji and everyday punctuation now pass, so there is no list of quote marks to miss one from. The app's reason also has a box of its own, and an app's name is plain letters.
- A hidden character made two memories look like the same source. Names are now compared as drawn, and each gets the words only it has and its number.
- Hundreds of long sources stalled the Mac. They are now sorted once instead of compared in pairs.
- On the phone, a Yes that failed let the next suggestion take the card's place. A failed answer no longer counts as an answer.
- The card that says a suggestion changed also said nothing was saved, which was wrong when another device had said Yes. It no longer says so.

Second recheck by the same reviewer: three closed, two still open for one unusual kind of text each. Both fixed, with tests:
- A hidden character between a letter and its accent still made two memories look like the same source. Names are now made plain again until nothing changes, and only then compared.
- A few characters grow up to eighteenfold when made plain, and a memory full of them still stalled the Mac. At most 20,000 characters of a source, and a million across one change, are now read.
Also taken in: three more letters that draw like a quote mark, and an app that calls itself a built-in word such as "constructor".
Accepted: other rare letters may still resemble a quote mark. The real closing mark always follows, and the app's reason has a section of its own.
Third recheck by the same reviewer: both closed, with two new ones in the same code:
- An accented letter from another alphabet, such as ё for ë, still made two sources look like one. Looking for look-alikes always leaves one more, so the approach changed: whenever a change cites more than one memory, each name carries its own number. The words that differ still follow when two start alike.
- Codes for memories that do not exist shortened how much of a real one was read, without saying so. They no longer count, and a source that was cut always ends in "…".
Accepted: two sources alike for as far as they are read are told apart by number only.

Accepted: letters with more than three marks of their own, such as fully pointed Hebrew, are named as marked, and an invisible mark between two emoji is not named.
Accepted: numbers beside right-to-left letters can appear in another order (KNOWN-LIMITS.md).

Fourth recheck by the same reviewer: numbers held, with three new faults in the names themselves. A name built from characters that grow could be cut without "…", a run of loose marks took up to ten seconds, and two sources could still differ in words the name left out.

### Sources, a different approach, 2026-12-30
Four rounds each found another way to make two names mislead, so NorthKeep no longer tries to tell sources apart by name. Jay agreed to one more round.
- In the changed words a source is only a number: "from memory 2".
- Under them, each cited memory is a row with its number and first words, read from its first 192 characters. "…" follows whenever that is not the whole memory.
- A tap opens the exact text, with hidden and look-alike characters named, as in the change itself.
- A change lists only the memories in its changed words. A new summary lists all of them, three at first with "Show all".

First review of that approach, 2026-12-30: CLEARED WITH WOUNDS. 19,931 random edits kept numbers and rows matched. Five wounds, each fixed:
- On the Mac, showing both full versions dropped the list of memories. It now shows there too.
- An older version of a memory looked current on the Mac and was a bare code on the phone. Both apps now use one lookup, and the row says "This memory has changed since". A move to another folder alone does not count.
- An app could type "(from memory 1)" like our own note on the phone. Ours is now a filled label, and typed look-alikes are marked "words in the text, not a source".
- Another suggestion arriving closed the memory being read. Now only the count moves.
- Leaving a code out could join two words ("now [code]here" read "nowhere"). A space always stays.
Recheck, same day: all five closed. Two new gaps, both fixed: a real code placed inside typed words hid them from the "not a source" mark, so words are now joined before the check; and the phone kept an old "has changed since" answer while a card stayed open, so it now reads it each time. Other phrasings, such as "see memory 2", are not marked; the filled label is what tells ours apart.
Second recheck, same day: CLEARED, no findings. Noted: on the phone a source label opens its row without scrolling to it, and VoiceOver uses the rows rather than the labels.
First-time testers, same day: the job was done with one wrong turn, pressing "from memory 2" when it did nothing. It now opens that memory's row on both apps. "2 of 2" disagreed with the badge's 4; both apps now say how many are left.
Accepted: when an app changes a fact but keeps its code, the code is not in the changed words, so that memory is not listed. KNOWN-LIMITS says so.

## Built iPhone pages, 2026-12-30: CLEARED WITH WOUNDS, fixed
A fresh reviewer attacked the iPhone setup, key, sharing and connecting pages. The share stamp matched the Mac's through three rounds of both devices syncing, the key stayed hidden unless the phone's own check passed, and no warning was lost. Four wounds and a scar, each fixed:
- Pressing Back while a folder was being sent let the late answer close the next page. It now closes only itself.
- People who already share with others had no pointer to removing someone. Both apps now give the command. Someone who joined a folder still cannot leave it; KNOWN-LIMITS says so.
- After deleting the online copy, the page said it was gone while erasing was still under way. It now says it is off, with each server's progress below. The Mac says the same.
- Opening a saved copy while locked said "Your copy is open." It now goes to the password page.
- Send again vanished after a failed retry. It stays.
Accepted: a phone with no saved server looks for the online copy on ours when the person taps Get my memories. Someone running their own server sets it first in Settings, Advanced, Server addresses.
Recheck, same day: four closed, one open. The command the apps now point to could not be finished, because nothing listed the member ids, and a wrong id was reported as success while nobody was removed. The list now shows full folder ids, and a wrong id removes nobody, says so, and lists the ids that are there. An end-to-end test covers it.
