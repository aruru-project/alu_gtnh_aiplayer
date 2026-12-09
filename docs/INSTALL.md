# 安装

装好以后是这样：服务器上多一个 mod，旁边跑着一个 Node 程序（大脑）。你在浏览器里打开大脑的面板，填好模型，点“上线”，它就出现在游戏里。

## 要准备什么

- 一台 GTNH 2.9.0 服务器，你能往 `mods/` 里放文件，也能重启。别的版本没试过。
- 跑大脑的机器，装好 Node 24。和游戏服务器放在同一台最省事。
- 只有自己编译 mod 时才要：JDK 25，并且能联网。第一次编译要下载 Minecraft 和 Forge 的开发依赖，几百 MB。
- 一个大模型接口：OpenAI 兼容（Chat Completions）或 Anthropic 兼容（Messages）都行，要支持工具调用，上下文越大越好。也可以不用 API，改用本机的 ChatGPT 或 Claude 订阅，见第四步。
- 建议准备：GTNH 2.9.0 的客户端整合包 zip 和 Python 3，用来生成中文的任务书、物品名和配方。
- 可选：大脑机器上装 Chrome 或 Chromium。只有“按她的眼睛看一眼”的看图功能要用，没有也不影响别的。

## 第一步：装上身体

从 [Releases](https://github.com/aruru-project/alu_gtnh_aiplayer/releases) 下载最新版本：

- `aiplayer-<版本>.jar`：身体，放进服务器的 `mods/`。
- 源码压缩包（Source code）：解压后里面的 `brain/` 就是大脑，第二步用。

想自己编译 mod 的话：

```bash
git clone https://github.com/aruru-project/alu_gtnh_aiplayer.git
cd alu_gtnh_aiplayer/mod
./gradlew build
```

先把 `JAVA_HOME` 指向 JDK 25。Windows 上请在 Git Bash 或 WSL 里运行。产物在 `mod/build/libs/`，用名字里不带 `-dev`、`-sources` 的那个 jar。

停服，把 jar 放进服务器的 `mods/`，再启动。日志里出现下面这行就装好了：

```
Bridge listening on 127.0.0.1:25590
```

服务器目录下会多出两个文件：

- `config/aiplayer/aiplayer.json`：mod 的配置，比如端口、允许它执行哪些指令。
- `config/aiplayer/bridge-token.txt`：大脑连身体用的口令。**别给别人看**，拿到它就能完全控制这个 AI 玩家。

身体只监听本机，不用开防火墙端口。

## 第二步：启动大脑

大脑不用编译，也不用 `npm install`：

```bash
cd alu_gtnh_aiplayer/brain   # 用源码压缩包的话，是解压出来的那个目录下的 brain/
npm start
```

第一次启动会打印面板地址和一个随机口令：

```
[panel] 面板地址：http://127.0.0.1:28765/
[panel] 首次启动，已生成面板访问口令：…
```

- 面板默认只能在本机打开。想在局域网里的其他电脑上打开，启动前设环境变量 `AIPLAYER_PANEL_HOST=0.0.0.0`。
- 模型接口要走代理时，启动前设 `NODE_USE_ENV_PROXY=1` 和 `HTTPS_PROXY=http://…`。
- 想让它在后台长期运行：Linux 用仓库里的 systemd 模板 `brain/aiplayer-brain.service`，文件里写了要改哪几行。Windows 上请自己用任务计划程序之类的方式常驻，我们没测过。

## 第三步：生成本地资料（建议）

没有本地资料，大脑也能跑，但物品名、配方只能问服务器，都是英文，配方也不全。

下面两样只要客户端整合包 zip 和 Python 3，各花不到一秒。在仓库根目录执行：

```bash
python3 tools/make-packdata.py quests --client <客户端包.zip> --out brain/packdata   # 任务书
python3 tools/make-packdata.py guide  --client <客户端包.zip> --out brain/packdata   # 游戏内指南（按 G 打开的那本）
```

物品表、完整配方册和图标要从一个真的游戏客户端里导出，需要桌面环境，花十几分钟。步骤见 [PACKDATA.md 的“怎么导出”](PACKDATA.md#怎么导出)，目前只在 Linux 上做过。

生成或更新资料以后，要重启大脑才会读到。

## 第四步：在面板里配置

打开面板，用上面的口令登录，进 **设置**：

1. **游戏连接**：口令文件填服务器目录下 `config/aiplayer/bridge-token.txt` 的完整路径。端口默认 25590，没改过就不用动。
2. **模型**：添加服务商，填接口类型、服务地址、API key 和模型名，点“测试连接”。再给对话线、干活线各选一个模型。
   用 ChatGPT 或 Claude 订阅时：先用运行大脑的系统用户登录相应 CLI（`codex login` 选 ChatGPT，或 `claude auth login` 选 Claude 账号），再在这里添加对应的订阅接口，模型名填 `default` 或具体型号，测试连接后分配给对话线或干活线。只用 API 或 ChatGPT 订阅时不用 npm。用 Claude 订阅还需要官方 Agent SDK 和平台原生程序：手动启动的，先在 `brain/` 运行 `npm ci --omit=dev --include=optional`（需要 npm 源或本机已有完整缓存）；用部署脚本的，已有 Claude 订阅配置时它会自动安装，首次部署就要用 Claude 可以执行 `AIPLAYER_CLAUDE_SDK=yes tools/live deploy`，见[部署说明](DEPLOY.md)。
3. **玩家**：在“身份和听谁的”里给它起名字，填主人名单（你们的游戏名）。填了以后，只有主人能指挥它。

然后点面板左上角玩家卡片上的 **上线**，它会出现在出生点。想让它直接出现在你身边，管理员在游戏里执行 `/aiplayer spawn <名字>`。

API key、记忆和对话历史都存在 `brain/data/` 里。别把它提交到 git，也别发给别人。

## 第五步：让它在游戏里能干活

- **给工具**：GTNH 里原版和 GT 的镐、铲挖不动东西，要给它匠魂工具。扔在它脚边，它会自己捡。
- **领地**：基地在 ServerUtilities 认领的区块里时，队伍主人执行 `/team status <它的名字> ally`。不然它挖、放、开箱子都会被拒绝。
- **皮肤**：`skin <它的名字> set <正版用户名>`。

然后在游戏里叫它的名字说话就行。

## 装好以后要知道的事

- 默认无敌、不掉饱食度，可以在面板里关掉。
- 紧急停止：管理员执行 `/aiplayer stop <名字>` 取消它的全部任务，`/aiplayer despawn <名字>` 让它下线。
- 它能执行的服务器指令有白名单，默认只有 `home` `sethome` `delhome` `homes` `spawn` `back` `tell` `msg` `w` `tpa` `tpaccept` `team join`。要加的话，改服务器上 `config/aiplayer/aiplayer.json` 里的 `allowedCommands`，再重启服务器。
- 服务器开着白名单时，它第一次上线会被自动加进去。
- 在出生点保护范围内，它和普通玩家一样，点不了也挖不了。
- 图纸：把 `.schematic` 放进服务器的 `config/aiplayer/schematics/`，或者在面板上传。箱子、楼梯、机器这类带朝向或内容的方块它还不放，会列出来留给人。
- 它算一个在线玩家。服务器按在线人数跳过夜晚时，它也算在人数里。
- 订阅模式下，对话线、干活线和每个子任务各自续用自己的 CLI 会话。工具返回、新聊天和新的游戏状态都以增量发送。会话 ID 随游戏历史保存，重启后也可续接。清空历史、压缩改写上下文、更换模型，或上次调用中断导致进度无法确认时，会从大脑保存的历史重新建立会话。身体执行已排队动作期间无需调用模型。
- 已知问题：
  - 库存统计不准。没上 AE 时，同一种东西分散在很多个箱子、抽屉里，备料和缺料检查可能少算；上了 AE 以后，ME 存储总线对着的箱子、JABBA 桶、末影箱、P2P 这些情况可能重复算或漏算。
  - 打不开铁门这类红石门；不会疾跑；要进被栅栏围住的地方时，可能挖地道绕进去。
  - AE2 的无线终端没有实测过；ME 网络的流体和下单合成还没做。

## 出问题时

| 现象 | 先查 |
|---|---|
| 面板左上角写着“游戏还没配置” | 设置里没填口令文件，或者路径不对 |
| 面板说连不上游戏 | 服务器日志里有没有 `Bridge listening`；mod 是不是装在服务器上，而不是客户端 |
| 口令被拒绝 | 填的 `bridge-token.txt` 不是这台服务器的 |
| 模型测试连接失败 | 服务地址、key、模型名；要走代理时有没有设 `NODE_USE_ENV_PROXY=1` |
| 名字都是英文，配方很少 | 没生成本地资料，见第三步 |
| 在基地里什么都动不了 | 领地权限，见第五步 |
| 挖不动方块 | 没给匠魂工具 |
| 忘了面板口令 | `brain/data/config.json` 里的 `panel.password` |

## 更新

拉取最新代码以后：

- **只改了大脑**：重启大脑就行，不用停游戏。
- **改了身体**：换上新版的 jar（从 Release 下载或自己编译），替换服务器 `mods/` 里的旧 jar，再重启服务器。它没做完的任务会在重启后接着做。

我们自己在 Linux 正式服上用 `tools/live` 发布和回滚大脑，做法见 [DEPLOY.md](DEPLOY.md)。
