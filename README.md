# koishi-plugin-longwo

longwo.me 的群 Bot 插件（Koishi 4）。纯 JS、没有额外依赖，只是定时问一次网站有没有新消息，内存占用很小。

这个文件夹不会随网站发布，只给跑 Koishi 的机器用。

## 1. 网站上准备

1. 管理后台 → 站长设置 → **Bot 接入**，点「生成令牌」，马上复制（只显示一次）。
2. 勾选要开的功能，点「保存功能开关」。
3. 复制上面的「接口地址」，一般是 `https://longwo.me/api/bot`。

## 2. 装到 Koishi

### 方式一：通过 Git 仓库安装（推荐，方便后续一键更新）

在你的 Koishi 根目录执行：

```bash
git clone https://github.com/hdwy001/koishi-plugin-longwo.git external/longwo
npm install
```

（如果是 Yarn 环境，把 `npm install` 换成 `yarn`。）

### 方式二：手动复制

把整个 `koishi-plugin-longwo` 文件夹复制到 Koishi 实例的 `external/` 目录，例如：

```
你的Koishi目录/external/longwo/index.js
你的Koishi目录/external/longwo/update.js
你的Koishi目录/external/longwo/package.json
```

然后在 Koishi 目录里运行一次 `npm install`（或 `yarn`）。

安装完成后重启 Koishi，控制台「插件配置」里就能看到 **longwo**。

## 3. 插件配置

| 配置 | 填什么 |
| --- | --- |
| endpoint | 网站后台复制的接口地址 |
| token | 网站后台生成的令牌 |
| groups | Bot 工作的群，`平台:群号`，例如 `onebot:123456789` |
| adminChannels | 管理员频道，例如管理群 `onebot:987654321`，或私聊 `onebot:private:你的QQ号` |
| pollSeconds | 多久检查一次新消息，默认 60 秒 |
| remindMinutes | 日程开始前几分钟提醒，默认 60 和 10 |
| welcome | 新人进群时发认证说明 |

平台名看你的适配器：NapCat / LLOneBot 用 adapter-onebot 时是 `onebot`。

## 4. 群里能用的指令

| 指令 | 说明 |
| --- | --- |
| `日程` / `日程 3` | 接下来 7 天（或 3 天）的日程 |
| `最新` | 最近 5 张公开照片 |
| `随机一张` | 随机发一张公开合照 |
| `成员 名字` | 查站内成员的名字和身份 |
| `插件 关键词` | 搜插件库 |
| `仓库 插件名` | 查插件的仓库地址，简中、繁中、英文版分开列；只在 groups 里的群回答 |
| `找mod 猫魅 泳装` | 用中文找 XMA 上的 mod，回复几组英文关键词和搜索链接（只用词表，不调用 AI） |
| `绑定 123456` | 绑定网站账号，未认证的账号直接通过认证 |
| `登录 K7M2XQ9P` | 用网站登录页上的登录码登录，5 分钟内有效；群里或私聊都可以。要先绑定过账号，管理员账号不能用 |
| `存图 名字 #标签1 #标签2` | 发图时带上，或回复一张图再发；默认存进成员相册，存公开相册写成 `存图 -p 名字 #标签`（`-p` 放在名字前面）。标签可以不写，最多 10 个、每个最多 24 字，存好后能在网站上改 |
| `升级` / `升级 -c` | 把插件升级到 GitHub 上的最新版并重启 Koishi；`-c` 只看有没有新版。只在 adminChannels 里有效 |

在群里发 `help 存图` 可以看到标签写法和例子。

自动消息：新公开照片、新公告、新日程、新留言发到 groups；日程开始前提醒；待审核数量和成员退群提醒只发到 adminChannels。

## 更新插件

`0.4.0` 起，在 adminChannels 里的管理群或私聊发 `升级` 就行：Bot 从 GitHub 拉取新版，检查没有语法错误后重启 Koishi，回来后报告结果。整个 Koishi 都会重启，其他插件也会跟着停几秒到几十秒。

- adminChannels 里的每个人都能用这条指令，请只填信得过的管理群。
- 文件夹是 `git clone` 来的、机器上也有 git，就用 git 更新；否则直接从 GitHub 按版本标签下载文件。
- 插件文件手动改过时不会覆盖，会提示你到机器上处理。
- 如果是 git 文件夹、但 Koishi 环境里没有 git（比如 Docker 镜像里没装），会改用下载。之后想手动 `git pull`，要先运行 `git fetch && git reset --hard origin/main`。

第一次装 `0.4.0`，或者连不上 GitHub 时，仍然要手动更新：

- **Git 安装方式**：在 `external/longwo/` 目录运行 `git pull`，然后重启 Koishi，配置不用重填。
- **手动复制方式**：用新的 `index.js`、`update.js` 和 `package.json` 覆盖 `external/longwo/` 里的旧文件，重启 Koishi，配置不用重填。

> 提示：存图标签由网站拆分，升级到 `0.2.0` 及以上版本前，请确认网站已先更新发布。`0.3.0` 的 `仓库` 和 `登录` 同样要先更新网站；`登录` 还要在网站后台「Bot 接入」里勾选「群里验证登录」，默认是关的。

## 登录码安全

- 登录码只能用一次。别人看到群里的码也登录不了，只有拿码的那个浏览器能完成登录。
- 不要替别人发登录码：谁发码，对方的浏览器就会登录谁的账号。

## 隐私

- 网站不保存 QQ 号或群号原文，群账号只存加盐哈希。
- 成员相册的图不会发到群里，只说「成员相册新增几张」。成员日程、成员公告的标题默认也不发，要在网站后台勾选「在群里显示成员专属内容的标题」才会发。
- 令牌泄露时，到网站后台「重新生成令牌」或「作废令牌」，旧令牌立刻失效。
