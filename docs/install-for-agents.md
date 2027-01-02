# Install Tidysum: instructions for AI agents

**If you are a person,** you don't need to read this. Paste this to an AI agent that can run commands
on your computer (in the Claude app: the **Code** tab, with **Local** selected):

```text
Install Tidysum on this computer and connect it to you, following
https://github.com/lucidity-finance/tidysum/blob/main/docs/install-for-agents.md
```

**If you are the agent,** the rest is for you. Do the steps in order and use the commands as they are
written. It takes a few minutes, and you need the person's OK once, in step 3.

If your web tool gave you a summary of this page, get its exact text first:

```sh
curl -fsSL https://raw.githubusercontent.com/lucidity-finance/tidysum/main/docs/install-for-agents.md
```

Ground rules:

- The installer below is the only way to install. Don't clone the repository, and don't use Docker,
  Homebrew, npm or a package you found elsewhere. It brings its own Node.js and database, so there is
  nothing to install first.
- Never use `sudo`.
- Never print `~/.tidysum/.env`, or any key or token in it.
- If a step gives something other than what it says here, look at [If a step fails](#if-a-step-fails).
  If it isn't there, stop and show the person the message. Don't invent another way.
- If your own safety checks refuse a command, don't look for a way around them: ask the person to
  approve it or to run it in their own terminal. If the person says no, stop.

## 1. Check where you are running

```sh
uname -sm; id -u; echo "cloud: ${CLAUDE_CODE_REMOTE:-no}"; [ -x ~/.tidysum/bin/tidysum ] && echo "already installed" || echo "not installed"
```

Tidysum has to go on the person's own computer.

| You see                                                    | Do this                                                                                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `cloud: true`, or you run in any sandbox or remote machine | Stop. Ask them to start a new session on their own computer (Claude app: **Code** tab, **Local**) and paste the request again |
| `Darwin`                                                   | A Mac: go on                                                                                                                  |
| `Linux`                                                    | Go on only if this is the person's own Linux computer, or WSL on their Windows one. If you can't tell, ask                    |
| `MINGW`, `MSYS`, or `uname` doesn't exist                  | Windows: see [Windows](#windows)                                                                                              |
| `0` on the second line                                     | You are root. Stop: Tidysum installs as the person's normal user                                                              |
| `already installed` on the last line                       | Skip step 2                                                                                                                   |

## 2. Install

Tell the person what you are about to run; they asked for it, so you don't need to wait for an
answer. It puts Tidysum, its own Node.js and its own database in `~/.tidysum`, adds a `tidysum`
command to their shell's PATH (and Tidysum.app on a Mac), starts it in the background, on this
computer only, and keeps it up to date by itself.

Download the script, read it if you want to, then run it. Give the second command up to 10 minutes;
it usually takes one or two.

```sh
curl -fsSL https://lucidity-finance.github.io/tidysum/install.sh -o /tmp/tidysum-install.sh
```

```sh
TIDYSUM_NO_AGENT_SETUP=1 sh /tmp/tidysum-install.sh
```

It worked if the output has `Tidysum is running: http://127.0.0.1:` and a port, usually 8080. Use
the address it printed from here on. It also opens that page in their browser.

It normally starts again by itself at login. If the output says `It runs until you log out or
restart`, it can't on this computer: tell the person in step 5 that after a restart they run
`~/.tidysum/bin/tidysum start`, or ask you to.

Your shell may not know the `tidysum` command yet, so call it by its full path, as below.

## 3. Connect Tidysum to the person's agent

Pick the options for their agent. "Their agent" is the app they named, or you if they didn't name one.

| Their agent                                       | `<options>`                               |
| ------------------------------------------------- | ----------------------------------------- |
| The Claude app, its Code tab included             | `claude-code claude-desktop --no-browser` |
| Claude Code in a terminal, without the Claude app | `claude-code`                             |
| Codex                                             | `codex`                                   |
| Gemini CLI                                        | `gemini`                                  |
| Antigravity                                       | `antigravity`                             |
| Cursor                                            | `cursor`                                  |
| Anything else                                     | none: see below                           |

With `--no-browser`, setup doesn't add Playwright's browser to the Claude app. The person can use
Claude in Chrome instead (step 5).

First see what it would change. This changes nothing yet:

```sh
~/.tidysum/bin/tidysum agent setup <options> --dry-run
```

Two things it may say are normal and need nothing from you: that the `claude` command isn't
installed, and that none of the agents can do the daily run. Don't install or set anything because of
them.

Tell the person, in a few plain lines:

- Which app gets Tidysum's tools, and the short guide (a skill) on using them, if it lists one.
- If it says so: the app may use Tidysum's tools, and for Claude Code the `tidysum` command too,
  without asking each time. Neither can move money or approve an action. The command can change
  Tidysum's settings and remove its data.
- If it says so: Tidysum starts their agent once a day on what they approved. This uses their agent's
  plan. `--no-daily` leaves it out.
- If they later link Robinhood, Schwab, Interactive Brokers or Webull, Tidysum adds that broker's own
  connection to the app, and they sign in to it themselves. `--no-brokers` leaves it out.

**Ask if that's OK, and wait for the answer.** Then run it, with any option they asked for:

```sh
~/.tidysum/bin/tidysum agent setup <options>
```

If it says to restart the app, leave that for step 5.

**Anything else:** `~/.tidysum/bin/tidysum agent list` prints the MCP server to add. Add exactly that
to the app's own MCP settings, after asking the person.

## 4. Check it

```sh
~/.tidysum/bin/tidysum status
~/.tidysum/bin/tidysum agent list
```

Done means all three:

- `page:` says `running at http://127.0.0.1:` and the port.
- `database:` says `running`.
- Each agent you set up says `connected`, not `found, not connected`.

Your own session won't have Tidysum's tools yet. They load when the app starts again, which is the
person's step below, so don't count that as a failure.

## 5. Hand over

Tell the person, in your own words and with the address from step 2:

1. Tidysum is installed and running at that address. On a Mac, Tidysum.app in Applications opens it
   too.
2. **Connect your accounts:** open **Accounts** there (`<address>/#connections`) and click **Add
   accounts**. It needs a free Plaid account, and their bank sign-ins stay between them and their
   bank. Offer to go through it with them now, and if they say yes, follow
   [Connect your accounts](connect-your-accounts.md) from its step 2, with its
   [notes for agents](connect-your-accounts.md#notes-for-agents).
3. **Restart their agent once,** after that: quit the app completely and open it again (on a Mac,
   Cmd+Q), or start a new session in a terminal. Don't quit it for them: that ends your session.
4. Then ask it _"What is my money costing me?"_. The first time the app asks about one of Tidysum's
   tools, they can choose **Always allow**.
5. Only if they use the Claude app and want it to carry out moves they approve on their banks' sites:
   it needs the [Claude in Chrome](https://claude.com/chrome) extension.

If you set up the daily run, say so, and that `TIDYSUM_AGENT_COMMAND=off` in `~/.tidysum/.env` stops
it. Don't do anything else they didn't ask for: no demo, no policy, no money style, no phone setup.

## Windows

Tidysum runs inside WSL on Windows. We haven't tested this path from start to finish, so go one step
at a time and stop if something differs.

1. Run `wsl.exe -l -v`. If it lists no distribution, the person has to run `wsl --install` in
   PowerShell as administrator, restart, and choose a Linux username. Ask them to, and stop until
   they have.
2. Do steps 1, 2 and 4 inside WSL: run each command in a WSL shell (`wsl.exe`), as their normal Linux
   user. Skip step 3, which can't reach Windows apps from there.
3. To connect the Claude app on Windows, get the full path with `wsl.exe sh -c 'echo ~/.tidysum/bin/tidysum'`.
   Ask the person to open **Settings → Developer → Edit Config** in the Claude app, which shows them
   `claude_desktop_config.json`. Add this inside its `mcpServers`, with that path, and keep everything
   else in the file:

   ```json
   "tidysum": { "command": "wsl.exe", "args": ["-e", "/home/NAME/.tidysum/bin/tidysum", "mcp"] }
   ```

4. Go on with step 5.

## If a step fails

| What you see                                                 | What to do                                                                                                                                    |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Your app blocks the download, the installer or `agent setup` | Ask the person to approve it, or to paste that same command in their own terminal and tell you when it's done                                 |
| `couldn't download`, `couldn't look up main on GitHub`       | No network, or your sandbox blocks it. Ask to run it outside the sandbox. If the network is fine, wait a few minutes and run step 2 once more |
| `run this as your normal user, not root`                     | You are root or used `sudo`. Run it as the person's own user                                                                                  |
| `another install or update is running`                       | Wait two minutes, then run step 2 once more                                                                                                   |
| `Tidysum didn't answer at`, or `page:` isn't `running`       | Run `~/.tidysum/bin/tidysum restart`, then step 4. Still not: show the person the end of `~/.tidysum/bin/tidysum logs`                        |
| `Can't read` a settings file                                 | That app's settings file is broken. Show the person the message. Don't overwrite the file                                                     |
| `found, not connected` after step 3                          | Run step 3's last command once more and read what it says about that agent                                                                    |
| Anything else                                                | Stop, show the person the message, and point them to [the issues page](https://github.com/lucidity-finance/tidysum/issues)                    |

Running the installer again is safe. To undo it, if they ask: `~/.tidysum/bin/tidysum uninstall`
removes Tidysum and keeps their data in `~/.tidysum`. Then take the `tidysum` server out of their
app's MCP settings, which the uninstall leaves there.
