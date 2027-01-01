# 共享空间 Orca 插件

[English](README.md) | 简体中文

团队文件，拖进 Orca 就共享。文件放在你们自己的 S3 存储里。

![共享空间：在 Orca 里用 S3 存储，拖进来就上传](assets/store/cover.webp)

- 拖进来就上传，文件夹也行；大文件点「上传」，全速传
- 填 4 项就能用，不用另搭服务器
- 复制路径给 AI，它就能取文件、传新文件，改不了也删不掉原有的

## 安装

从插件目录装：上架以后，在 Orca 的插件页（Plugins）里搜「共享空间」或 Shared Space，点安装。

用命令装：

```
orca plugin install DuoWeiTree/shared-space-orca-plugin
```

Linux 上这个命令可能叫 `orca-ide`。

第一次运行不会马上装，会先列出插件要的权限，并给出一条带批准码的命令。看过没问题，再运行那一条。

更新和卸载：

```
orca plugin update duoweitree.shared-space
orca plugin uninstall duoweitree.shared-space
```

## 第一次使用

1. 在 Orca 右边栏点文件夹图标。
2. 填地址、存储桶、访问密钥、私有密钥。
3. 点「检查并连接」，就能看到文件。
4. 想让 AI 帮忙的，再到「连接设置」里装 AI 技能。

每一步怎么做、连不上怎么办，见[使用说明](docs/使用说明.md)。

## 看看怎么用

图里的数据都是编的。

**传。** 拖到面板上，或拖到某个文件夹上。同名的先问您：替换、两个都留，还是跳过。一次拖的超过 20 MB，会请您在窗口里再选一次。断网或重开 Orca 后接着传。

![把文件拖到面板上，面板提示会传到哪里](assets/store/drag-upload-zh.webp)

**连。** 填地址、存储桶、访问密钥、私有密钥。RustFS、Amazon S3、Cloudflare R2 都实测过，[不同在哪](docs/S3和R2对照.md)；别家兼容 S3 的没有试过。

![连接页，填地址、存储桶、访问密钥和私有密钥](assets/store/s3-storage-zh.webp)

**交给 AI。** 先在「连接设置」的「AI 技能」那一行点「安装」，默认不装，随时可以移除。Claude、Codex 等就能列目录、下载、上传新文件。遇到同名的会停下来，不覆盖。

![终端里的技能命令，旁边的设置写着技能装在哪里](assets/store/agent-skill-zh.webp)

**整理。** 新建文件夹、改名、下载、删除。**删除后插件里不能恢复。** 界面有中文和英文，默认跟随 Orca，在「连接设置」里可以改。

![Orca 右边栏里的共享空间面板，上面是文件列表，下面是传输队列](assets/store/transfers-zh.webp)

## 权限和隐私

- **两条权限：** 以您的账号在电脑上运行自己的程序；在自己的加密文件里存取机密（私有密钥）。另外加一个面板、一个状态栏图标。多出别的就不要批准。
- **只连您填的存储**，会用系统里设好的代理。不收集使用数据。
- **密钥能做什么，用插件的人就能做什么。** 给别人用之前，请先在存储那边收窄密钥的权限。「起始文件夹」不是权限。
- **放在电脑上的：** 设置、记录和日志在 `~/.shared-space-orca`，卸载后还在。日志里有文件名和存储地址，没有密钥，不要公开贴出来。私有密钥由系统密码库加密，卸载时删掉。
- **AI 技能**点了安装才有，放在 `~/.agents/skills/orca-shared-space`；已经有 `~/.claude` 时，还有 `~/.claude/skills/orca-shared-space`。选择记在 `~/.shared-space-orca/ai-skill.json`。
- **全部清掉：** 先等传完或取消，点「断开连接」，卸载插件，再删掉 `~/.shared-space-orca`。

每样东西放在哪、为什么要这些权限，见[详细说明](docs/详细说明.md)。

## 要求和限制

- Orca 1.4.291 或更新。
- **macOS 没有测过。** Linux 在用。Windows 11 测过上传和下载，断了接着传、AI 技能没有测过。
- Linux 上点「上传」要有系统的选择窗口，常见的桌面都自带。Mac 和 Linux 上用 AI 技能要有 `curl`。
- 登录后的 Claude 或 Codex 自己去用技能，还没有测过。AI 跑在 WSL 或远程电脑上时，看不到技能。

每个系统、每个版本测过什么，见[详细说明](docs/详细说明.md#要求和已知限制)。

## 许可

[MIT](LICENSE)。没有第三方运行依赖。

## 开发

```
npm install
npx tsc -p .
dev/test.sh
```

测试要用 Docker 起一个临时的 RustFS。`BUN` 要指向和 Orca 同版本的 Bun。
