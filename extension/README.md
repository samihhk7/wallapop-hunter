# CompuSam Auto-send (Chrome extension)

Sends the Wallapop messages you mark **Auto-send** in CompuSam (Telegram or HQ),
from your own logged-in Wallapop in this Chrome, one at a time.

- Only messages you approved with Auto-send. Nothing else.
- At least 90 s between messages; never during quiet hours or past your daily
  message limit (set in HQ › Settings).
- Stops itself if Wallapop shows a CAPTCHA, a login page or anything unexpected.
- Starts in **dry run**: opens the seller's chat and fills the message without
  sending, so you can check it.

## Install (once)
1. Chrome → `chrome://extensions` → turn on **Developer mode** (top right).
2. **Load unpacked** → choose this `extension` folder.
3. Click the puzzle icon → pin **CompuSam Auto-send**.
4. HQ › Settings › Auto-send → **Copy** the key → paste it in the extension → Save.

## First run
1. Leave **Dry run** ticked, tick **Auto-send is on**, Save.
2. On a card, tap **🤖 Auto-send** (Telegram) or **Auto-send** (HQ).
3. Within a minute a background tab opens the seller's chat with the message
   filled in. Check it. The card comes back to your desk (nothing was sent).
4. Happy with it? Untick **Dry run** → Save. From then on Auto-send sends for real.

Keep Chrome open and logged in to Wallapop. Wallapop's rules don't allow
automated messaging; the extension sends at a normal pace from your account,
but the account risk is yours.
