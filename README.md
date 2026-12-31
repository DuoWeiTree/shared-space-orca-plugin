# Shared Space (共享空间) for Orca

English | [简体中文](README.zh-CN.md)

Browse, upload and download your team's files inside Orca. The files stay in your own S3-compatible storage.

![Shared Space: S3-compatible storage in Orca, drag and drop to upload](assets/store/cover.webp)

The interface is in **English and Chinese**. It follows Orca's language by default. The pictures use made-up data.

## Highlights

### Works with S3-compatible storage

Fill in four things: endpoint, bucket, access key and secret key. There is no server to set up and no extra account.

Tested on **RustFS**, **Amazon S3** and **Cloudflare R2**. Other S3-compatible services should work but have not been tried. What differs between the three is in the [comparison (Chinese)](docs/S3和R2对照.md).

![The connection page with endpoint, bucket, access key and secret key](assets/store/s3-storage.webp)

### Drag files in to upload

Drop files or whole folders onto the panel, or onto a folder in the list. If a name is already taken, you choose: replace, keep both, or skip.

Dragging is meant for small files. Above 20 MB in total, you are asked to pick the files again in a system window. For large files use the Upload button, which runs at full speed.

![Dragging a file over the panel, which shows where it will be uploaded](assets/store/drag-upload.webp)

### An optional skill for your AI agents

Copy a path from the panel and give it to an agent such as Claude or Codex. The skill maps the path to the right place in your storage, so the agent can:

- list folders
- download files and folders
- upload **new** files and folders, and check progress

Agents cannot overwrite, rename, move or delete. Only you can, in the panel. If a name is already taken, the agent's command stops and nothing changes.

The skill is **not installed by default**. Open Settings in the panel and press Install next to AI skill. The same place shows the exact folders and has a Remove button.

![Skill commands in a terminal, next to the settings that show where the skill is installed](assets/store/agent-skill.webp)

### Also included

- **Resume.** After a lost connection or an Orca restart, transfers continue where they stopped.
- **Download** single files or whole folders to your Downloads folder, without overwriting anything there.
- **English and Chinese.** To choose one yourself, open Settings in the panel and pick 中文 or English under 语言 / Language. It changes at once and is remembered. File names, and the order files are listed in, stay the same.
- **Organise.** Create folders, rename and delete. Before deleting, the panel counts the files and asks you to confirm. **Deleted files cannot be restored from the plugin.**

![The Shared Space panel in Orca's right sidebar, with a file list above and the transfer queue below](assets/store/transfers.webp)

## Install

From the plugin directory: once the plugin is listed, open Plugins in Orca, search for Shared Space or 共享空间, and install it.

From the command line:

```
orca plugin install DuoWeiTree/shared-space-orca-plugin
```

On Linux the command may be called `orca-ide`.

The first run installs nothing. It shows what the plugin asks for and prints a second command with an approval code. Check the list, then run that command.

To update or remove:

```
orca plugin update duoweitree.shared-space
orca plugin uninstall duoweitree.shared-space
```

## First use

1. Click the folder icon in Orca's right sidebar.
2. Fill in the endpoint, bucket, access key and secret key.
3. Press Connect. Your files appear.
4. Optional: install the AI skill in Settings.

There is a full [user guide (Chinese)](docs/使用说明.md).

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
- If the plugin has crashed when you uninstall it, broken skill links can remain. See [how to delete them (Chinese)](docs/AI命令.md#卸载后留下的断链).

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

## License

[MIT](LICENSE). No third-party runtime dependencies.

## Development

```
npm install
npx tsc -p .
dev/test.sh
```

The tests need Docker for a temporary RustFS. Set `BUN` to the same Bun version that Orca uses.
