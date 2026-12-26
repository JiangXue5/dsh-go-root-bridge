# dsh-go-root-bridge · Root 桥接

给 DSH 手机版（dsh-go）用的 Root 桥接插件，适用于 KernelSU 系 root 的手机（KSU、KowSU 等）。
插件和 KernelSU 模块使用同一个版本号，当前为 **1.6.0**。

装好后，DSH 容器里的助手可以直接在手机上执行 root 命令、读写宿主文件，不用每次连 adb；手机界面里也会多出「权限状态」和「Root 诊断」两个面板。

> 最早来自 Koshca（https://github.com/saul-soul）的版本，这个仓库继续维护，并加上了 rootd 通道、诊断面板和会话说明注入。

## 它能做什么

- 在容器里执行宿主 root 命令（uid 0），走本机 rootd 服务或 adb su。
- 让助手读写手机宿主上的文件，比如 `/data`、`/system`、`/sdcard`、`/proc`。
- 在对话详情页的「插件」页签 /「全部功能」里显示权限状态和诊断面板。
- 自动安装 `rb` 命令，并把用法写进 `~/.dsh/AGENTS.md`，新对话会直接知道怎么用。

## 怎么拿到 root

插件会按顺序自动尝试两条通道：

| 通道 | 怎么工作 | 需要什么 |
|---|---|---|
| rootd（默认，推荐） | KernelSU 模块 `dsh_rootbridge` 开机后常驻 `127.0.0.1:47200`，只接受带 token 的本机请求 | 装一次模块，重启手机 |
| adb（备用） | 通过无线调试配对后执行 `adb shell su` | 配对无线调试，并给 Shell 授权 |

## 安装

### 1. 安装插件

在手机上的 DSH 环境里运行（web profile）：

```sh
dsh plugin --profile web add github:JiangXue5/dsh-go-root-bridge
```

也可以下载 Release 里的 `dsh-go-root-bridge-1.6.0.tgz`，再运行：

```sh
dsh plugin --profile web add /path/to/dsh-go-root-bridge-1.6.0.tgz
```

装完重启一次 DSH 引擎（或 App）。插件加载后会自动做好这几件事：

- 把 `rb` 命令放到 `/root/bin/rb` 和 `/usr/local/bin/rb`
- 启动并守护 root 桥 daemon
- 把 Root 桥接的用法写进 `~/.dsh/AGENTS.md`

### 2. 安装 KernelSU 模块（使用 rootd 通道时需要）

下载 Release 里的 `dsh_rootbridge-1.6.0.zip`，然后在 KernelSU 管理器里：模块 → 从本地安装 → 选择这个 zip → 重启手机。

重启后 rootd 会自动启动，并和容器同步 token，不需要再手动点按钮。

## 怎么用

在容器终端里直接用 `rb`：

```sh
rb ping                              # 看桥接是否在线
rb exec 'id'                         # 在宿主执行 root 命令
rb list host:/data/adb               # 列出宿主目录
rb read host:/data/adb/dsh/bridge/status   # 读宿主文件
rb write host:/data/local/tmp/x - < x      # 写宿主文件，内容走 stdin
rb stat host:/path                   # 看文件信息
rb mkdir host:/path                  # 建目录
rb rm host:/path                     # 删文件或目录
```

- 路径默认在容器自己的 rootfs；要操作手机宿主上的真实路径，加 `host:` 前缀，比如 `host:/data`、`host:/system`、`host:/sdcard`。
- 想确认是不是真 root，看 `rb exec 'ls /data/adb'` 能不能列出宿主目录；只看 `id` 不够，容器里的 proot 也会把 uid 显示成 0。

## 面板说明

- **权限状态**：显示是否已提权、内核钩子、会话说明、adb 状态、uid、reboot 通道，还有无线调试配对表单，以及「重新探测 / 注入说明 / 移除说明 / 复制报告」。
- **Root 诊断**：显示 rootd 的 pid、运行时间、端口、模块版本、token 和 handler 状态、socket 往返耗时、审计日志末尾，以及「重新自检 / 重启 rootd / 整理目录 / 同步 token / 复制诊断」。

两个容易误会的地方：

- **内核钩子**：这项检测的是 KernelSU 的 su 重定向钩子是否生效。容器里看不到 `/system/bin/su` 时，插件会通过 rootd 到宿主侧检测。就算显示未生效，也不影响 rootd / adb 通道。
- **reboot 通道**：走 rootd 或 adb 时显示「可用（...本机服务）」。旧版 KernelSU 的 reboot 超级调用在 KSU 3.x 已经移除，显示「旧式内核通道不可用（errno 38）」属于正常现象，不影响 rootd。

## 排障

| 现象 | 处理 |
|---|---|
| `rb` 报 `ConnectionRefused` | rootd 没起来：在面板里点「重启 rootd」，或重启手机（模块服务会自启） |
| 诊断面板「47200 监听」显示红 | 同上；或看 `/data/adb/dsh/bridge/service.log` 最后几行 |
| 面板显示 `backend: adb` | rootd 暂时不可用，走了 adb 兜底；可在「权限状态」里重新配对 |
| `reboot: errno 38` 或「旧式内核通道不可用」 | 正常现象，不影响 rootd |
| 安装插件提示 DSH 版本不兼容 | 1.6.0 起不限制 DSH 版本；确认安装的是 1.6.0 或更新的包 |

## 目录和文件

容器里的运行时文件放在 `~/.dsh/run/`（跟随 `$DSH_HOME`），不会写进插件所在的 `node_modules`：

```text
$DSH_HOME/run/
├── rootbridge.sock      # 容器内 rb ↔ daemon 的 unix socket（0600）
├── rootbridge.sock.lock # 单实例锁
└── rootbridge.log       # daemon 与监督器日志（自动轮转）
```

手机宿主上的数据统一放在 `/data/adb/dsh/`：

```text
/data/adb/dsh/
├── bridge/
│   ├── token          # 24 字节随机 token，权限 0600
│   ├── handler.sh     # rootd 连接处理脚本
│   ├── restart.sh     # 重启 rootd
│   ├── tidy.sh        # 清理旧目录
│   ├── status         # pid / 端口 / rootfs / 版本
│   ├── audit.log      # 命令审计（自动轮转）
│   └── service.log    # 启动 / 退出日志
└── tmp/               # 上传暂存，超过 1 天自动清理
```

KernelSU 的模块文件在 `/data/adb/modules/dsh_rootbridge`，这是 KSU 规定的模块位置，属于正常情况。

## 版本兼容

- 不声明 `engines.dsh`，也不依赖 `@deepseek-ai/dsh-*` 包，任意 DSH 版本都可加载，不锁上限。
- 没有 `dshGo` 服务或没有原生面板接口的旧版本，仍会自动铺好 `rb` 命令并启动 daemon，只是不显示界面面板。
- 有 `dshGo.panel` 的版本会自动注册「权限状态」和「Root 诊断」面板；面板协议不兼容时只跳过界面，不影响 root 桥本身。

## 安全

- rootd 只监听 `127.0.0.1:47200`，请求要带 token；token 存在 `/data/adb/dsh/bridge/token`，权限 0600。
- 模块目录和数据目录权限 0700，unix socket 权限 0600。
- 插件不联网上传任何密钥，诊断只包含权限元数据和命令前缀。
- root 命令的执行仍要经过 Agent 这边原有的审批流程。

## License

MIT
