# Shared Space (共享空间) for Orca

English | [简体中文](README.zh-CN.md)

Your team's files in Orca's sidebar: drag to upload, click to download, ready for your AI agents. Runs on your own S3 storage.

![Shared Space: S3-compatible storage in Orca, drag and drop to upload](assets/store/cover.webp)

- Drop files or whole folders to upload; large files run at full speed with the Upload button
- Four fields to connect, no server to set up
- Give a path to your AI agent: it can fetch and add files, never overwrite or delete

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

## See how it works

The pictures use made-up data.

**Upload.** Drop onto the panel, or onto a folder in the list. If a name is taken, you choose: replace, keep both, or skip. If one drop is over 20 MB, you pick the files again in a window. Transfers resume after a lost connection or an Orca restart.

![Dragging a file over the panel, which shows where it will be uploaded](assets/store/drag-upload.webp)

**Connect.** Fill in the endpoint, bucket, access key and secret key. Tested on RustFS, Amazon S3 and Cloudflare R2 ([how they differ, in Chinese](docs/S3和R2对照.md)). Other S3-compatible services have not been tried.

![The connection page with endpoint, bucket, access key and secret key](assets/store/s3-storage.webp)

**Hand it to AI.** First press Install next to AI skill in Settings. It is not installed by default, and you can remove it at any time. Claude, Codex and other agents can then list folders, download, and upload new files. If a name is taken they stop instead of overwriting.

![Skill commands in a terminal, next to the settings that show where the skill is installed](assets/store/agent-skill.webp)

**Organise.** Create folders, rename, download and delete. **Deleted files cannot be restored from the plugin.** The interface is in English and Chinese. It follows Orca by default, and you can change it in Settings.

![The Shared Space panel in Orca's right sidebar, with a file list above and the transfer queue below](assets/store/transfers.webp)

## Permissions and privacy

- **Two permissions:** run its own code with your user account, and store secrets (your secret key) in its own encrypted file. It also adds one panel and one status bar item. Do not approve anything beyond this.
- **It connects only to the storage you enter**, through your system proxy if one is set. It sends no analytics.
- **Anyone using the plugin can do whatever the key allows.** Limit the key on the storage side before you share it. The start folder is not a permission.
- **On your computer:** settings, records and logs are in `~/.shared-space-orca` and stay after you uninstall. Logs contain file names and the storage address, but no keys. Do not post them publicly. The secret key is encrypted with the system keychain and deleted when you uninstall.
- **The AI skill** is there only if you installed it: in `~/.agents/skills/orca-shared-space`, and in `~/.claude/skills/orca-shared-space` if `~/.claude` already exists. Your choice is kept in `~/.shared-space-orca/ai-skill.json`.
- **To remove everything:** let transfers finish or cancel them, press Disconnect, uninstall the plugin, then delete `~/.shared-space-orca`.

Where each item is kept, and why each permission is needed: [details](docs/details.md).

## Requirements and limits

- Orca 1.4.291 or later.
- **macOS has not been tested.** Linux is in use. On Windows 11, uploads and downloads were tested; resume and the AI skill were not.
- On Linux, the Upload button needs a system file picker, which most desktops have. On macOS and Linux, the AI skill needs `curl`.
- A signed-in Claude or Codex using the skill on its own has not been tested. Agents running in WSL or on a remote computer do not see the skill.

What was tested on each system, and with which version: [details](docs/details.md#requirements-and-known-limits).

## License

[MIT](LICENSE). No third-party runtime dependencies.

## Development

```
npm install
npx tsc -p .
dev/test.sh
```

The tests need Docker for a temporary RustFS. Set `BUN` to the same Bun version that Orca uses.
