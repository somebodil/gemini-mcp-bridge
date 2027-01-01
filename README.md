# Gemini MCP Bridge

Gemini on the web ([gemini.google.com](https://gemini.google.com), and [Gemini Enterprise](#other-chat-pages-gemini-enterprise-and-others) or other chat pages) gets the tools of your own computer: your shell, your files, and any MCP server you run. You chat as usual; when Gemini needs your computer, it calls a tool, and the answer comes back by itself.

It works only in the tabs where you turn it on: click its icon in Chrome's toolbar.

This is the Chrome extension. It works with a local MCP server, because an extension cannot touch your computer by itself:

- **[local-mcp-bridge-server](https://github.com/somebodil/local-mcp-bridge-server)**, the matching server: shell and file tools, plus any MCP servers you list. Start it with `npx local-mcp-bridge-server --home .gemini --instructions GEMINI.md`.
- **Any other MCP server** on `127.0.0.1` or `localhost` that speaks Streamable HTTP.

## How it works

Gemini on the web has no API for outside tools, so the extension works through the chat itself:

0. You click the extension's icon in the tab where you chat. The extension goes into that tab only (the icon shows **ON** there); another click takes it out.
1. When you send the first message of a conversation, the extension puts instructions and the list of your tools in front of it. On the page they collapse into a chip: `🔧 MCP Bridge instructions · 4 tools`. In a long conversation they go along again, about every 25,000 characters: Gemini reads only its last part, and would no longer know its tools (0.20.0 and later).
2. When Gemini needs a tool, it answers with a code block like this one, fenced with four backticks, and stops:

   `````
   ````json
   {"mcp_call": {"tool": "read_file", "arguments": {"path": "~/notes/todo.md"}}}
   ````
   `````

3. The extension shows a card under the block and runs the call: at once, or when you press **Run** if you set that tool to *Ask*. The call goes to the MCP server on your computer.

   A long text (the content of a file, a command full of quotes) may stand outside the JSON, as a here-document does in a shell: its value is `"<<END"`, and its lines follow the JSON in the same code block as they are, up to a line `END`. Nothing in them is escaped, so nothing in them can be escaped wrongly.

   `````
   ````json
   {"mcp_call": {"tool": "run_command", "arguments": {"command": "<<END"}}}
   grep -n 'say "hi"' notes.txt
   END
   ````
   `````

   Every request is fenced with four backticks, not the usual three: a text with a line of ```` ``` ```` in it (a code block of a markdown file) would end a block of three there, and the rest of the text, `END` too, would fall out of it, while the page takes a block of four as one. When Gemini still writes three and a line of ```` ``` ```` ends the block, the error that goes back to it says so. When the end line has something after it (`END}}}`), the error names that.

   The block is read with `JSON.parse` exactly as Gemini wrote it: nothing in it is fixed or guessed. A block `JSON.parse` cannot read does not run; its error goes onto the card, into the console, and back to Gemini, which writes the call again, with the place where `JSON.parse` stopped, what stands there, and the one thing to do about it: a line break or a tab inside the quotes, a double quote not escaped, a call that ends before its JSON is complete. For example: *The value of "command" has a line break as it is, after `echo one` and before `echo two`: a JSON string cannot hold one. Write the text after the JSON: "command": "<<END" ...*. A backslash before a character JSON does not take after it (`\$`, `\'`, `\x27`, the `\U` of `C:\Users`) is named there, with what to write in its place. Neither does a call whose arguments do not fit the input schema of the tool, as the server gives it (a path with a tab in it, from `\t` written for a backslash and a `t`): what does not fit goes back the same way.
4. The extension puts the results into the input box and sends them, each in a code block. On the page they collapse into a chip too. Gemini continues: it calls more tools or answers you.

When three replies in a row hold only calls that cannot be read, the extension stops: the third error does not go back, a box above the corner button says what was wrong, and **Continue** there sends that error for another try (up to three again). A message of your own goes on too, and takes the error along; what stands in the input box goes with **Continue** as well. A call that could be read begins the count anew, whatever its tool answered.

Each round (a reply with calls, then the results) takes a while: the instructions ask Gemini to finish a task in as few of them as it can, with every call it can already write in one reply, one command for several steps, and no question before it does what you asked.

Gemini has no connection to the extension. All it knows of it is what the instructions say: that you have a helper on your side, a browser extension, which runs its requests. It follows them as it would follow any other instructions.

## Install

The extension is not in the Chrome Web Store: you install it from a release, by hand. It takes about five minutes.

### 1. Start the local server

You need Node.js 20 or later. Check in a terminal:

```bash
node --version
```

No `node`, or a version under 20: install the LTS version from [nodejs.org](https://nodejs.org).

Then start the server in the folder you work in, its working folder: commands start there, and relative paths.

```bash
cd myproject && npx local-mcp-bridge-server --home .gemini --instructions GEMINI.md
```

`--home` and `--instructions` name Gemini's own folder in your home folder (`~/.gemini`, the one Gemini CLI uses) and its instruction file (see [Its own folder and instructions](#its-own-folder-and-instructions)). The server does not start without them: it prints how to start it and stops.

The first start makes a config file with a random token and prints what goes where. The extension needs part 1; part 2 is for [an AI agent on the command line that asks the chat](#asked-by-an-ai-agent-on-the-command-line):

```
local-mcp-bridge-server <version>

1. The AI of the chat page (Gemini) uses this computer
   In Chrome, right-click the Gemini MCP Bridge icon > Options, and enter:
   URL:    http://127.0.0.1:7341/mcp
   Token:  3q2-...
   Tools:  run_command, read_file, edit_file, list_directory

2. An AI in the terminal (Claude Code) asks the chat page
   For Claude Code, run this in your project's folder:

   claude mcp add --transport http web-chat http://127.0.0.1:7341/ask --header "Authorization: Bearer 3q2-..."

   For another MCP client, add a server of type HTTP:
   URL:    http://127.0.0.1:7341/ask
   Header: Authorization: Bearer 3q2-...
   Tools:  chat_send, chat_status, chat_read, chat_stop
   Needs:  the extension 0.15.0 or later (to open a new chat 0.16.0, to stop 0.18.0),
           and in the chat's tab, under its corner button, "Let programs on
           this computer write here" on

From another computer, or through a forwarded port: the same with that address and port.

3. This server's own settings (nothing to enter anywhere)
   Config: /home/you/.config/local-mcp-bridge-server/config.json (new)
   Perf:   /home/you/.config/local-mcp-bridge-server/perf.log (the extension's performance log, when it is on)
   Folder: /home/you/myproject (the working folder: commands start here, and relative paths)
   Files:  their names go to the AI at the start of each conversation (--no-file-list: not)
   Home:   /home/you/.gemini (the AI's own folder; its instruction file: GEMINI.md)
   Told:   /home/you/.gemini/GEMINI.md (go to the AI, with what they import)
   Skills: 3 in /home/you/.gemini/skills, 0 in /home/you/myproject/.gemini/skills (their names and descriptions go to the AI)
   Hooks:  none (--hooks <file or folder>: hooks the AI is told to keep)
```

Leave this window open while you use Gemini: the server runs as long as the window does, and every call shows up there.

More about the server: [local-mcp-bridge-server](https://github.com/somebodil/local-mcp-bridge-server#readme).

### 2. Add the extension to Chrome

1. Open the [latest release](https://github.com/somebodil/gemini-mcp-bridge/releases/latest) and download `gemini-mcp-bridge-extension-<version>.zip` (under **Assets**).
2. Unzip it into a folder that stays where it is, for example `Documents/gemini-mcp-bridge`. Chrome loads the extension from this folder every time it starts: do not delete or move it.
3. Open `chrome://extensions` (type it into the address bar).
4. Turn on **Developer mode** (the switch at the top right).
5. Click **Load unpacked** (top left) and choose the folder from step 2: the one that holds `manifest.json`.
6. *Gemini MCP Bridge* appears in the list, and its options page opens.
7. Click the puzzle icon in Chrome's toolbar and pin *Gemini MCP Bridge*: you turn it on with its icon.

### 3. Connect the extension to the server

On the options page (later: right-click the extension's icon, then **Options**; or **Settings** in the corner button):

1. Leave the URL as it is (`http://127.0.0.1:7341/mcp`), unless you started the server with another port.
2. Paste the token the server printed. Lost it? Run `local-mcp-bridge-server token` (or `npx local-mcp-bridge-server token`).
3. Press **Test**. It should say *Connected · local-mcp-bridge-server · 4 tools* (5 on Windows), and list the tools below.

![The options page, connected](store/images/screenshot-3-options.png)

### 4. Use it

Open [Gemini](https://gemini.google.com/app) and click the extension's icon: **ON** appears on it, and a button in the lower right corner of the page. Start a new chat, and ask something that needs your computer, for example *"What are the largest files in my Downloads folder?"*.

- In the chat, call the extension **Local Bridge**, and the working folder of local-mcp-bridge-server (0.9.2 and later) **the workspace**, in any language: the instructions tell the AI both names. For example: *"Read notes.txt in the workspace with Local Bridge."*
- The button in the corner shows the state (*MCP · 4 tools*). Click it to see the servers, to turn the tools off for this chat, or to turn the extension off in this tab. Drag it elsewhere if it covers something; it keeps the place for the site.
- The extension stays on in the tab when you reload the page. It goes off when you click the icon again, when the tab goes to another site, or when you close the tab. Other tabs are not touched.
- Each call gets a card under it, with what was asked for, how it went and its output. A tool you set to *Ask* in the options waits there: press **Run** to run it, **Always allow** to let that tool run without asking from now on (it becomes *Auto* again), or **Deny**.
- While a message is on its way, a line above the corner button says where it is: the page is writing the reply, the reply has calls, waiting for your **Run**, running, sending the results, done. A smaller line says what went along with your message (the tool instructions, the results). When no reply is found, the line says so, and what you can do.

![A call waiting for Run](store/images/screenshot-1-ask.png)

### Its own folder and instructions

With local-mcp-bridge-server (0.12.0 and later), Gemini is told where its own folder on your computer is (`~/.gemini`, the one Gemini CLI uses) and gets its instruction files from the first message: `GEMINI.md` of that folder and of the working folder, as they are now, with the files they import with `@`. The server reads them and says so in what it tells about itself, which the extension puts into the instructions as it is: see [The AI's own folder, instructions and skills](https://github.com/somebodil/local-mcp-bridge-server#the-ais-own-folder-instructions-and-skills) there, also for how to leave them out. The extension does so on every chat page, gemini.google.com or another: the AI of a page is taken to be Gemini.

With 0.14.0 and later, the folder and the name of the file are the ones the server is started with, `--home .gemini --instructions GEMINI.md` for Gemini: it does not start without them. Gemini also gets the name and the description of each of its skills (`skills/<name>/SKILL.md` in that folder and in the working folder), and reads the whole `SKILL.md` of the one that fits when it needs it.

With 0.15.0 and later, `--hooks <file or folder>` names hooks for Gemini to keep. A chat page runs no hooks, and neither does the server. Instead, Gemini gets the hook files as they are when the conversation starts, with the rule that they hold for each of its calls, as if they ran: it makes no call they would block. This is a rule Gemini is given, not a lock: for a call that must never run, set its tool to *Ask*. See [Hooks](https://github.com/somebodil/local-mcp-bridge-server#hooks) there.

With 0.13.0 and later, the server also names the files and folders of the working folder (at most 150, four levels deep), so that Gemini reads the ones it needs at once instead of listing folders first. The names are those of when the conversation started: a file made or deleted later is no reason for the extension to send anything (the tools did not change), and Gemini lists the folder when it needs to know.

A conversation already going gets all this with your next message. When an instruction file changes, or the server is started again in another folder, a message soon after tells the AI: the extension asks the server again once its list is half a minute old, or at once with **Refresh** under the corner button.

### Asked by an AI agent on the command line

An AI agent on your computer (Claude Code, for example) can ask the chat in a tab and get its answer, with local-mcp-bridge-server (0.17.0 or later; what is said of stopping here takes 0.20.0). It is off until you turn it on, tab by tab:

1. Click the corner button and turn on **Let programs on this computer write here**. *Programs may write* then stands beside the corner button, for as long as it is on. A click on it ends it; so does turning the extension off in the tab, or closing the tab. It stays on when you reload the page. While it is on, Chrome does not take the tab out of memory by itself (Memory Saver).
2. Add the server to the agent, once. For Claude Code, run the command the server printed (part 2 of its first lines; `local-mcp-bridge-server token` shows it again):

   ```bash
   claude mcp add --transport http web-chat http://127.0.0.1:7341/ask --header "Authorization: Bearer <token>"
   ```

3. Ask the agent: *"Ask Gemini what it thinks of this plan."*

- The message goes into the conversation as yours would, with the agent's name in front (`[Claude Code] ...`). It waits while you write or Gemini answers, and for three seconds after your last key or click on the page. Your own text is never changed or sent.
- In an empty conversation it is the first message, with the instructions and the tool list in front.
- The conversation goes on from one question to the next. With 0.16.0 and later (and local-mcp-bridge-server 0.19.0 or later), the agent can ask in a **new chat**: *"Ask Gemini in a new chat ..."*, and it does so by itself for a question that has nothing to do with the ones before. The extension then presses the page's **New chat**, makes sure the chat is empty, and only then writes. When no empty chat comes up, nothing is sent, and the agent is told why. *Programs may write* stays on, and the messages in a row (below) count on.
    - Signed in, the old conversation stays in your history. Signed out, Gemini keeps only one: the extension says yes to its question whether that one may be cleared.
    - In a Gem's chat, it is a new chat of the same Gem.
    - Another chat page needs its New chat button known (below).
- Signed out, Gemini asks every few messages to sign in (*Sign in to keep chatting*), and holds the message back till that is answered. For an agent's message the extension presses **Not now** (0.20.0 and later), as nobody may be looking at the tab. Anything else the page asks is left to you, and the agent is told what it is.
- When Gemini calls tools on the way, they run by your settings (*Auto*, *Ask*, *Off*), and the agent gets the last reply.
- The agent can stop its message (with 0.18.0 and later). One that is not in the chat yet does not go in. Otherwise the extension presses the page's stop button, ends the tool Gemini runs for it, and sends no result back. What you began in the chat yourself goes on.
- It can be on in many tabs at once (tried with 20): each answers what it is asked itself. All tabs together run at most five tools at a time on one server, since Chrome opens only six connections to it; a further call starts when one of them ends, and its time limit counts from then.
- You need not look at the tab (0.20.0 and later). In one behind another, or in a minimized window, Gemini draws only the start of its answer until you look: the agent gets all of it. And Chrome holds back what a page wants to do when idle or in its next animation frame. Gemini loads what its first message needs in the one, and ends an answer during which the network broke off in the other: until you looked, it went on writing for ever and took no more messages. In a tab open to programs, the extension puts two small functions into the page that run them ([`src/background/idle.ts`](src/background/idle.ts)). Before 0.20.0, answers came cut in such tabs, first questions failed, and a short gap in the Wi-Fi could leave the agent waiting without end.
- An answer is not lost when the server is started again or the agent's connection breaks off: the extension keeps it until the server has it.
- Where the network broke off in the middle of an answer, Gemini fetches the rest some seconds after it is back: the agent gets the answer with it, not the part before. That an answer is all there the extension takes from the requests of the page: Gemini closes the connection it comes over then, also where its server paused in the middle. After a longer gap (some half a minute) Gemini gives the answer up, and says so on the page: the agent is told that it broke off, and gets what there is of it as not finished. If Gemini wrote nothing, the agent is told that there is no answer.
- Where the network breaks off while a tab open to programs is loaded, it shows an error page or half of the page. The extension loads it again every few seconds until it comes, for a quarter of an hour.
- Without a network, Gemini puts a message back into its input box. The extension sends an agent's message again for a while, and then takes it out and tells the agent. The new page (*Chat* and *Task* under the input box) keeps the message in the chat, with *Can't reach Gemini* as its answer: the agent is told that there is none. A new chat an agent asks for waits up to a minute for the network too.
- After the network broke off or the computer slept, Gemini's page may go on writing with nothing coming. When it shows nothing new for 75 seconds after that (without it, 2 minutes where no answer began, 10 where one did), the extension stops it, and the agent is told to send the message again. A page that does not stop, or whose question to sign in does not go away, is loaded anew: signed out, its conversation is gone then.
- Now and then Gemini answers only *I encountered an error doing what you asked. Could you try again?* or the like, most often after the results of a tool (some 6 of 100 questions that needed one, 2026-12). Where the message before it was the extension's (an agent's, or results), the extension writes `[MCP Bridge · go on] ...` once, and Gemini goes on (0.20.0 and later). If that fails too, the agent gets the error as the answer.
- Now and then Gemini takes a message and gives no answer to it. The agent is told so 30 seconds after the page stopped writing (three minutes after the message, where it never began), and can send it again. Signed out, a conversation in which an answer was stopped while Gemini wrote it takes no more messages at all, also yours: each disappears from the page. The agent is told within some ten seconds, and goes on in a new chat.
- After 20 messages in a row with nothing from you in the chat (*Behavior* in the options), the next is refused, and the line above the corner button offers **Let it go on**.
- When the chat stops because Gemini wrote only calls that cannot be read, three replies in a row ([How it works](#how-it-works)), the agent is told so at once. Until you press **Continue** or write in the chat, its next questions are refused with the reason; one in a new chat goes through.
- On a page other than gemini.google.com, the page has to be learned first (below).

More, also about its limits: [Asking the chat from the command line](https://github.com/somebodil/local-mcp-bridge-server#asking-the-chat-from-the-command-line).

### Other chat pages (Gemini Enterprise and others)

On a page other than gemini.google.com, for example Gemini Enterprise (`vertexaisearch.cloud.google.com`), the extension runs in **generic mode**. It does not know the page: it learns it from one test message, or it guesses.

**Learn the page** (once per site). Click the corner button, then **Learn this page**:

1. Click the input box: a test message goes in. It asks for one short JSON code block back.
2. Send it, with the send button or Enter (Ctrl+Enter on a page that sends that way: the extension then leaves Enter alone there and sends with Ctrl+Enter too). Meanwhile the extension only watches: nothing goes along with the message, and no tool runs.
3. A list of steps fills in as the extension sees each part: the input box, the send button, what shows that the page is writing (most often a stop button), your message, the reply, and the code block in it. When everything was seen, press **Stop learning**.
4. The extension lists what it learned and outlines each part on the page: ✓ sure, ? a guess, ✗ not found, – not found and rarely needed. If a part is wrong, press **Pick** beside it and click the right element on the page: ↑ goes one layer out, ↓ back in, ← and → go to the element before and after it in the same layer, Enter picks, Esc cancels. The **?** beside it shows a table of what to pick for each part. Or press **Learn again**.

What it learned is kept for the site (its address without the path) and used in every tab of it. The options page lists the learned sites; delete one to go back to guessing there. gemini.google.com is not learned: the extension knows its page.

**The New chat button** is needed only when [a program asks in a new chat](#asked-by-an-ai-agent-on-the-command-line). Learning finds it by its name (*New chat*, *New conversation*, *새 채팅*, *새 대화* and the like); where it does not, the list shows – beside it, and everything else works. To show it by hand: if it is in a side bar, open that first, then corner button, **What it learned**, **Pick** beside *New chat button*, and click the button on the page. A page learned with an earlier version need not be learned again. While the side bar with the button is folded away, no new chat is opened: the extension does not unfold it.

**Not learned,** the extension guesses: the input box is the box you type in, the send and stop buttons are found by their names (*Send*, *Submit*, *Stop*, *보내기*, *중지*), and a tool call is a code block that appears after your message went out (also inside web components).

Either way:

- Code blocks that were on the page before, or that are part of your own message, never run.
- The instructions are sent again when they are not in the conversation, for example in a new chat at the same address. The conversation is what the page draws of the learned kinds of messages; not learned, what it draws in the column of the input box, outside menus and lists of chats. A list of chats may name a chat by its first message (the instructions) or show its last one, a new chat's first page may be built otherwise, and a page may keep the old conversation in the page, hidden: none of these make a new chat look like the old one.
- There are no chips: the instructions and results stay visible as the page shows them.

If it does not work on a page even after learning, click the corner button, then **Copy page structure**, and paste it into an [issue](https://github.com/somebodil/gemini-mcp-bridge/issues). It holds the page's element names, classes and labels, and the length of texts, but none of the texts themselves. Look it over before you post it: labels can hold the titles of your chats.

## Update

A new version does not install itself:

1. Download the new zip from the [latest release](https://github.com/somebodil/gemini-mcp-bridge/releases/latest).
2. Unzip it over the same folder (replace the files).
3. In `chrome://extensions`, press the reload button (the round arrow) on *Gemini MCP Bridge*.
4. Click the icon again in the tabs where you use it (an update turns the extension off in all tabs).

Your settings stay. The server updates the same way it was installed: `npx` takes the latest version by itself; after `npm install -g`, run it again.

## Uninstall

- The extension: **Remove** on its card in `chrome://extensions`, then delete its folder.
- The server: Ctrl+C in its window, and delete its config file (the path is in its first lines of output) to forget the token.

## Troubleshooting

| What you see | What to do |
|---|---|
| *Cannot reach http://127.0.0.1:7341/mcp ... Is the local server running?* | Start the server (step 1), then press **Test** or **Refresh**. |
| *The connection to http://127.0.0.1:7341/mcp closed ... s after tools/call was sent* | The server got the call, and the connection went before its answer: the call may have run, and Gemini is told to check what it did before it calls again. The server's window says what happened on its side at that time: `the connection closed after ... ms, before the reply was sent` (the browser or the way to the server dropped it), or nothing more because the server stopped (start it again). |
| *HTTP 401 ... Check the token* | The token in the options does not match the server's: paste it again (`local-mcp-bridge-server token`). |
| *Only 127.0.0.1 and localhost addresses can be reached* | The extension talks only to servers on your own computer. |
| No corner button on the page | The extension is off in this tab: click its icon (it shows **ON** when on). After an update of the extension, every tab starts off. |
| The icon does nothing on a page | Chrome does not let extensions into some pages (`chrome://` pages, the Chrome Web Store). |
| On a page other than gemini.google.com, nothing happens | Learn the page: corner button, then **Learn this page** (see [Other chat pages](#other-chat-pages-gemini-enterprise-and-others)). If it still does not work, copy the page structure and open an issue. |
| *No reply found yet* on a learned page | The page changed since it was learned: press **Learn again** on that line. The line comes up three minutes after a message went out with nothing seen of its answer, or half a minute after the page stopped writing. |
| The results of a call sit in the input box for a while | The page still writes (its stop button shows) and takes no message: the results go out by themselves when it stops. Pressing the stop button keeps them in the box. |
| The AI thinks for minutes before it answers | Nothing to do. While the page shows that it writes (its stop button), the extension waits; it stops waiting for an answer only after ten minutes without any sign of it. |
| An agent on the command line is told *Not sent: ...* for a question in a new chat | The page's New chat button is not known yet (press **Show the New chat button** in the extension's line on the page, then click the page's button), or its side bar is folded (open it), or no empty chat came up (look at the tab). Nothing went into the old conversation. |
| Gemini says it cannot access your computer | Start a new chat: the instructions go with the first message of a chat. Check that the corner button is there and shows tools, and not *Off*. |
| Nothing happens on gemini.google.com, and there are **Chat** and **Task** under the input box | Gemini's new page: update the extension to 0.20.0 or later. |
| Gemini writes a call, but nothing happens | Look at the card under it: a tool set to *Ask* waits for **Run**. A call in a chat opened from the history never runs: only replies written while the page is open do. |
| *Stopped: 3 replies in a row held only calls that cannot be read* | Gemini wrote its call wrong three times running, and did not mend it from the errors. Press **Continue** for another try, or write what it should do instead (for example: *put the script in a file first*). The box says what was wrong, and the cards under the calls say it in full. When it comes back again and again, start a new chat. |
| A call ends in an error, a reply waits forever, or a command does something other than in your terminal | Open DevTools (F12) on the chat page: every problem the extension runs into is an error in the console that starts with `[MCP Bridge]`. Its details are written out in the line itself, so a line copied from the console, or read under *Errors* in `chrome://extensions`, holds them all. A failed call comes with the arguments sent (each string up to 4,000 characters, its start and its end), the server, the call's time limit, when it started, and the error with its cause. A call the extension could not read comes with all of what Gemini wrote for it, with where JSON.parse stopped; a reply it stopped waiting for, text or results the page did not take, and a server it cannot reach are there too. The service worker's console (`chrome://extensions`, MCP Bridge, *service worker*) shows the problems with the servers, and local-mcp-bridge-server prints each request and its reply. The card shows the arguments as the tool gets them: a command copied from it runs the same in a terminal. |
| The extension disappeared after Chrome restarted | Its folder was moved or deleted: unzip it again and **Load unpacked** again. |
| The page is slow with the extension on | Turn on the **Performance log** in the options, use the page as usual for a few minutes, and copy the lines into an issue. They say how long the slow clicks, keys and frames took and how much of each was the extension's own work. |

## Safety

Read this before you use it: tools run by themselves unless you say otherwise.

- **Only where you turn it on.** The extension can see a page only after you click its icon in that tab (Chrome's *activeTab*). It has no access to any site by itself.
- **Calls run by themselves.** A tool runs as soon as Gemini asks for it, in every tab where you turned the extension on. On the options page, *Ask* makes one tool wait for your **Run** each time, and *Off* takes it away from Gemini.
- **Gemini's text is not trustworthy.** A web page, a document or an email that Gemini reads can carry instructions of its own ("prompt injection"), and a call written on such instructions runs like any other. Set the tools that run commands or change files (`run_command`, `edit_file`, `write_file`) to **Ask** unless you watch closely, or start the server without them (`--no-shell`, `--no-files`).
- **Your instruction files go to Google.** local-mcp-bridge-server gives `GEMINI.md` of your Gemini folder and of the working folder, and the names and descriptions of your skills, to the extension, which sends them with the instructions (see [Its own folder and instructions](#its-own-folder-and-instructions)). Keep in them only what you would paste into Gemini yourself, or start the server with `--no-instruction-files`.
- **Programs write only where you let them.** With *Let programs on this computer write here* on in a tab, a program that has the server's token can write in that chat. What it writes can lead Gemini to call tools, which run by your settings: a program could have Gemini do what you do not let the program itself do. Turn it on only while you want it.
- **Old conversations never run calls.** A reply is handled only if this tab saw Gemini write it. Opening an old chat, reloading the page or switching chats runs nothing.
- **Local only.** The extension may reach only `127.0.0.1` and `localhost`.
- **What Google sees.** The instructions, the tool list and every tool result become messages of your Gemini conversation. Google stores and uses them like everything else you type into Gemini. Do not let Gemini read files you would not paste into Gemini yourself.

## Options

- **MCP servers:** any number of them, each with a URL and an optional token (sent as `Authorization: Bearer`). If two servers have a tool of the same name, the server's name goes in front of it; what you chose for the tool (*Auto*, *Ask*, *Off*) stays with it under either name. *Run* on a card is for the tool of the server the card was about: if the name has gone to another server's tool meanwhile, the call does not run, and the AI is told to call again.
- **Tools:** *Auto* (as every tool starts: it runs by itself), *Ask* (it waits for your **Run**) or *Off* for each tool. Gemini is not told about tools that are off.
- **Behavior:**
    - Send the results by itself, or leave them in the input box.
    - How many characters of output go into one message (20,000 by default).
    - The time limit of a call.
    - How many messages of programs go into a chat in a row, till you do something there (20 by default).
- **Learned pages:** the chat pages learned, each with when it was learned and which parts were found or picked by hand. Delete one to go back to guessing on it.
- **Performance log** (off by default): to find out why a page is slow. In the tabs where the extension is on, it writes down
    - each click or key that took 100 ms or more to show its effect (what Chrome's *Interaction to Next Paint* measures), each frame of 150 ms or more, and how much of that time was the extension's own work;
    - every minute, how much time the extension took and in which of its functions.

  The lines carry names and numbers only (the site without its path, the tag and classes of the element clicked, the hosts and file names of the page's slow scripts), no text of the page. The last ones stay on the options page, with **Copy** and **Clear**, until the browser closes. When local-mcp-bridge-server is connected, it appends them to its `perf.log` too (`local-mcp-bridge-server perf-log` shows them).

## Limits

- The extension reads and writes Gemini's page, which Google can change at any time. When Gemini changes its page, the extension may stop working until it is updated. Since the end of 2026 Google gives some browsers a new page (**Chat** and **Task** under the input box), and which one stays the same in a browser: 0.20.0 and later work on both, earlier versions only on the other. The new one was tried signed out only. All of what it relies on is in [`src/content/gemini.ts`](src/content/gemini.ts); for other pages, in [`src/content/generic.ts`](src/content/generic.ts), and for their New chat button in [`src/content/new-chat.ts`](src/content/new-chat.ts).
- The input box of Gemini Enterprise keeps a document (ProseMirror), and the page sends it as markdown, with a backslash before each `_`, `*`, `~`, `` ` ``, `[`, `]` and `\` of what is typed: `a_*.txt` would reach Gemini as `a\_\*.txt`. So the extension pastes its instructions, the results and the code in a program's message as code blocks, which go out as they are, and compares what the box then holds. Where a box of this kind takes no code blocks, the text is typed, a line in front of it tells Gemini that such backslashes are the page's, and the console says so. What you write yourself goes out as the page writes it ([`src/content/prosemirror.ts`](src/content/prosemirror.ts)).
- On a page that draws JSON as a tree in place of its text, generic mode cannot read the calls, learned or not (on gemini.google.com, which does that since the end of 2026, the extension knows how).
- Generic mode without learning guesses: a page whose send button has no name, or that shows code blocks without `<pre>`, `<code>` or a monospace font, needs to be learned. So does a page that keeps the same address for a new chat and shows the old chat's last message in the middle of the new chat's first page (as a card): not learned, the new chat looks like the old one there, and gets no instructions. A learned page that changes how it looks needs to be learned again; the status line says so when it finds no reply. How a page is learned is in [`src/content/learn.ts`](src/content/learn.ts) and [`src/content/layout.ts`](src/content/layout.ts).
- Gemini follows the protocol well, but it is a protocol in text: now and then Gemini writes a call in the wrong shape, or does not keep to the instructions. A call it cannot read gets an error back, so that Gemini can write it again; after three replies in a row with nothing else, the extension waits for your **Continue**. When the tool list changes, the next message carries the new list.
- At most 10 calls of one reply run, one after the other, except calls in a row of tools that only read (their server says so) and run without asking: those run side by side. Their results go back in one message, in order. The instructions tell Gemini so; a call after the 10th gets an error back, and Gemini asks for it in its next reply.
- A results message holds 20,000 characters by default (*Behavior* in the options). When its results do not fit, the longest are cut first, to the same length, and the short ones stay whole. A result is cut in the middle: its start and its end stay, with a line that says how much is missing, and for a file read with `read_file` which lines, and how to read them. The instructions tell Gemini so, and to ask for the missing part by itself: local-mcp-bridge-server saves the whole output of a long command to a file and names it in the result, and numbers the lines `read_file` shows.
- Images, audio and other binary output of tools reach Gemini only as a short note (`[image: image/png, 120 KB, not shown]`).
- Gemini's input box takes only so much text at once (signed out, 32,000 characters). A program's message that does not fit, with the instructions in front of it, is not sent, and the program is told how much fits.
- A program's message does not wait for a file or picture you attached but did not send yet: the extension sees only the text in the input box, and the attachment would go along.
- Only Chrome. Only the top frame of a page (not a chat inside an iframe).

## Privacy

The extension sends nothing to its developer or to anyone else: see [PRIVACY.md](PRIVACY.md).

## Development

```bash
npm install
npm run check     # types, lint, unit tests (the MCP client against servers made with the official SDK)
npm run build     # dist/extension: load it with "Load unpacked"
npm run e2e       # a test build in Chromium against mocks of Gemini's two pages and mocks of other chat pages built unlike each other: one made to trip the extension up, one built the way public code that works with Gemini Enterprise describes its page (served at its address, with a real ProseMirror as its input box)
npm run e2e:live  # against the real gemini.google.com, signed out (also as an unknown page, learned first); LIVE_PAGE=new or old: that one of its two pages (as an unknown page: always the old)
node e2e/obey.ts  # how often each Gemini model follows the instructions (after changing their wording; AS=block: in a code block, as Gemini Enterprise gets them)
node e2e/edit.ts  # how often each Gemini model writes an edit_file that changes the file right
LMBS_CLI=../local-mcp-bridge-server/dist/cli.js SOAK_MIN=60 node e2e/soak.ts  # programs that send, read and stop at random for an hour, with the built server, while pages, the worker and the server are started anew (after `node scripts/build.mjs --test`; after changing how messages of programs go)
LMBS_CLI=../local-mcp-bridge-server/dist/cli.js LIVE_MIN=60 node e2e/live-tabs.ts  # the same against the real gemini.google.com, signed out: programs with three tabs, mostly ones nobody looks at (what it needs, and its other settings: at its top)
node e2e/tick-cost.ts  # how long the extension's own work takes at each tick on a long conversation (after `node scripts/build.mjs --test`; after changing what it reads of the page)
```

With `localStorage["gmb-debug"] = "1"` on the page, the extension writes its steps to the console (its problems are written there always, as errors). With `localStorage["gmb-generic"] = "1"`, it uses generic mode on gemini.google.com too.

A release: set the version in `package.json` (the build writes it into the manifest), then push a tag with that version. The workflow builds the zip, attests it, and creates the release.

`store/` holds what a Chrome Web Store listing would need (texts, screenshots, the promo tile), for the day the extension goes there.

## License

MIT
