# CompuSam Auto-send (Chrome extension)

Lets the CompuSam team run your Wallapop inbox from this Chrome:

- **Reads your inbox** every minute (your own logged-in Wallapop) and hands new
  messages to the team. The Inbox employee answers sellers about the team's
  offers (never above the most you'd pay) and buyers about your listings (never
  below your floor), follows up when people go quiet, and sends you on Telegram
  only what it shouldn't decide alone.
- **Sends the queue**: replies first, then new offers, one message at a time, at
  least a minute apart. Nothing goes out during quiet hours (if you set any);
  new offers stop at your daily limit (HQ › Settings, default 30); replies and
  follow-ups are unlimited.
- Each message opens in a **small window in the corner of your Chrome** for a few
  seconds, then closes. It has to be on screen: Wallapop only draws its chat box
  on screen, so sending from hidden tabs doesn't work. The window doesn't take
  your keyboard. It won't send a message that's already in the chat.
- Wallapop only draws its chat in a window you can see, and while you work your
  own windows cover that small one. So (1.3.1) messages go out mostly when you've
  left the computer for a minute: the window then comes to the front for a few
  seconds. While you're working it tries in the background every 10 minutes
  instead of popping up every minute. ("Run now" always brings it to the front.)
- Sending needs the screen on and unlocked. With the screen
  locked, it keeps reading your inbox and holds the messages until you unlock.
- Stops itself if Wallapop shows a CAPTCHA, a login page or anything unexpected.
- Starts in **dry run**: opens the chat and fills the message without sending,
  so you can check it.

## Install (once)
1. Chrome → `chrome://extensions` → turn on **Developer mode** (top right).
2. **Load unpacked** → choose this `extension` folder.
   (Updating: press the ↻ reload button on the extension's card.)
3. Click the puzzle icon → pin **CompuSam Auto-send**.
4. HQ › Settings › Auto-send → **Copy** the key → paste it in the extension → Save.

## First run
1. Leave **Dry run** ticked, tick **Auto-send is on**, Save, then **Run now**.
2. The popup shows "Inbox read at …". Anything waiting opens in a small window
   with the message filled in. Check it; the card comes back to your desk
   (nothing was sent).
3. Happy with it? Untick **Dry run** → Save. From then on the team sends for real,
   and new offers go out by themselves (HQ › Settings › Autopilot).

Keep Chrome open and logged in to Wallapop, on a computer that doesn't sleep.
Wallapop's login pass lasts only about 5 minutes, and Wallapop's own page gets a
new one each time it loads. So the extension keeps one **pinned Wallapop tab**
and reloads it when the pass is about to run out (never while you're looking at
it). Leave that tab open; if you close it, the extension opens a new one. If it
still can't get in (you're logged out), it tries again every half hour or when
you press Run now, and HQ + Telegram tell you once.
The AI replies need `ANTHROPIC_API_KEY` on the Railway server; without it,
every new message comes to you on Telegram instead.

Wallapop's rules don't allow automated messaging; the extension works at a
normal pace from your account, but the account risk is yours.
