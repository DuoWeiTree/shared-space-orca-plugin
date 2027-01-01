# Shared Space: details

English | [简体中文](详细说明.md)

Permissions, where data is kept, and what has been tested.

## Permissions, privacy and local data

The plugin asks for two permissions:

| Permission | Why |
|---|---|
| Run its own code with your user account | To reach your storage, read and write the files you choose, open the system file picker, keep transfers running when the panel is closed, and take commands from agents on this computer |
| Store secrets in its own encrypted file | To keep your secret key |

It also adds one panel and one status bar item. Do not approve anything beyond this list.

**Network.** The plugin connects only to the storage you enter, through your system proxy if one is set. It sends no analytics.

**Your key decides what is possible.** Anyone using the plugin can do whatever the key allows. Limit the key on the storage side before you share it. The start folder setting only changes what the panel shows; it is not a permission.

**On your computer:**

| What | Where | When you uninstall |
|---|---|---|
| Settings and unfinished transfers | `~/.shared-space-orca` | Kept |
| Logs, 14 days | `~/.shared-space-orca/logs` | Kept |
| Interface language | `~/.shared-space-orca/language.json` | Kept |
| Choice about the AI skill | `~/.shared-space-orca/ai-skill.json` | Kept |
| Secret key | Orca's secret storage, encrypted with the system keychain | Deleted |
| AI skill, only if you installed it | `~/.agents/skills/orca-shared-space`, and `~/.claude/skills/orca-shared-space` if `~/.claude` already exists | Removed |
| Downloaded files | Your Downloads folder | Kept |

- Logs contain no keys, but they do contain file names, paths and the storage address. Do not post them publicly.
- Without a system keychain, the secret key is kept in memory only and you enter it again after restarting Orca.
- A skill of the same name that the plugin did not put there is left alone.
- If the plugin has crashed when you uninstall it, broken skill links can remain. See [how to delete them (Chinese)](AI命令.md#卸载后留下的断链).

**`ai-skill.json`** holds `{"install": true}` or `{"install": false}`. No file means not installed. Setup tools can write it before the plugin first starts, instead of pressing the button. It is read only when the plugin starts.

**To remove everything:** let transfers finish or cancel them, press Disconnect in Settings, uninstall the plugin, then delete `~/.shared-space-orca`.

## Requirements and known limits

- Orca 1.4.291 or later.
- On Linux, the upload button needs a system file picker: a desktop portal, `zenity` or `kdialog`. Most desktops have one.
- `curl` on macOS and Linux, for the AI skill only.

| System | Status |
|---|---|
| Linux | In use. The AI skill's install, update and removal were tested in an isolated Orca with version 0.2.3; both languages, and updating from 0.2.3, with 0.3.0 |
| Windows 11 | 0.2.1: uploads by picking files, picking a folder and dragging more than 20 MB. 0.2.0: small drag uploads and downloads. **Resume and the AI skill have not been tested** |
| macOS | **Not tested** |

- The AI skill's own instructions, some messages from its script and the logs are in Chinese.
- The skill commands were tested by running them directly. A signed-in Claude or Codex using them on its own has not been tested.
- Agents running in WSL or on a remote computer do not see the skill.

0.3.1 changes only the introduction and the docs. It works the same as 0.3.0.
