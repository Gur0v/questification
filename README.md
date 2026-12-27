# Questification

A [Sunbird](https://sunbird.tools/) plugin that completes Discord quests on desktop and mobile.

> [!WARNING]
> Discord may warn or ban accounts that complete quests with plugins. Use at your own risk.

## Features

- Completes video, game and activity quests, one at a time
- Quest board with rewards, progress and time left
- Optional auto-accept and auto-claim
- Now-playing panel on desktop

## Installation

In Discord, open **Settings → Sunbird** and add this plugin repository:

```
Gur0v/questification
```

You can also install from a URL, without automatic updates:

```
https://raw.githubusercontent.com/Gur0v/questification/main/questification.js
```

Then enable **Questification**, open its settings, turn on **I understand the risk** and
choose your quest types. Until then, it only reads your quests.

## Usage

Open the board with the **Quests** button in the chat header, or use a command:

| Command | Description |
|---|---|
| `/quests board` | Open the quest board |
| `/quests status` | Show quest status and Orb totals |
| `/quests refresh` | Refresh the quest list |
| `/quests run` | Accept and queue every quest it can do |
| `/quests stop` | Stop the running quest and the queue |
| `/quests claim` | Claim all completed quests |
| `/quests start <quest>` | Start one quest |
| `/quests skip <quest>` | Skip one quest |
| `/quests unskip <quest>` | Allow a skipped quest again |

## Settings

| Setting | Default | Description |
|---|---|---|
| I understand the risk | Off | Lets the plugin complete quests |
| Auto-complete quests | On | Queues quests as they appear |
| Auto-accept quests | Off | Accepts quests you haven't accepted |
| Quest types | Video | Video, Games, Activities |
| Rewards | All | Only queues quests with these rewards |
| Quest order | Expiry | Expiry or Orb value |
| Video pace | Real time | Catch up is faster on quests you accepted a while ago |
| Claim rewards automatically | Off | Claims rewards from completed quests |
| Show claimed quests | Off | Lists claimed quests on the board |
| Minutes between quest checks | 30 | 5 to 360, or 0 to turn off |
| Quests button in the chat header | On | Opens the board |
| Now-playing panel (desktop) | On | Shows the running quest above your account |
| Notifications | On | When quests appear, finish, fail or need you |

## Limitations

- Game quests usually only count on Discord for Windows with the game running.
- Stream quests need a real Go Live session with a viewer, so they aren't automated.
- If Discord asks for a captcha, claim that reward on Discord's own Quests page.
- Activity quests need at least one existing DM. Activity achievements briefly authorize the
  activity's app on your account, then remove it.

## Permissions

| Permission | Used for |
|---|---|
| `discord` | Reading quests and sending progress as you |
| `http` | Activity achievements, only at `https://<app id>.discordsays.com` |

## Development

Run the tests:

```bash
npm test
```

To release, update the version in `questification.js` (`@version` and `VERSION`) and
`package.json`, then:

```bash
npm run index
gh release create vX.Y.Z questification.js dist/external.json --title "vX.Y.Z"
```

## Credits

Based on [sunbird-questify-completer](https://github.com/pyoid/sunbird-questify-completer) by
pyoid and Toxin.Zero, a port of [Equicord's Questify](https://github.com/EtorixDev/questify) by
Etorix. Quest research by [aamiaa](https://gist.github.com/aamiaa/204cd9d42013ded9faf646fae7f89fbb)
and [nyxxbit](https://github.com/nyxxbit/discord-quest-completer).

Not affiliated with Discord, Sunbird or Equicord.

## License

[GPL-3.0-or-later](LICENSE)
