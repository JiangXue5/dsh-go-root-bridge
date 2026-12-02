# dsh-go-root-bridge · Root 桥接

> 上游：[Koshca](https://github.com/saul-soul) · 本分支加装了 rootd 模块通道、诊断面板与会话注入

dsh-go 原生插件：给容器内的 Agent 一条**不依赖 adb**的 root 通道，并在 App 里提供权限状态与诊断面板。
适用于 KernelSU 系（KSU / KowSU 等内核级 root）设备。

## 现在怎么拿 root

两条通道，插件自动选可用的一条：

| 通道 | 原理 | 依赖 |
|---|---|---|
| **rootd**（默认） | KSU 模块 `dsh_rootbridge` 在开机时用 busybox `nc` 常驻 `127.0.0.1:47200`，token 鉴权、只回环；容器内的 daemon 连它执行命令 | 装一次模块 + 重启手机 |
| **adb**（兜底） | `adb shell su -c '…'` | 无线调试配对 + KSU 里给 Shell 授权 |

容器内的 root 执行实测：`uid=0(root) … context=u:r:ksu:s0`。

## 面板

- **权限状态**（`perms`）：提权状态、内核钩子、adb 状态、uid、reboot 通道、无线调试配对表单，以及「重新探测 / 注入说明 / 移除说明 / 复制报告」。
- **Root 诊断**（`diag`）：rootd 的 pid 与运行时长、端口、模块版本、socket 往返耗时；检查清单（root 执行 / 47200 监听 / 模块文件 / token 与 handler / 延迟）；「重新自检 / 重启 rootd / 复制诊断」。

两个面板都在对话详情页「插件」页签与「全部功能」里。

## 会话注入（新对话自动知道）

插件加载时会把一段带 `<!-- dsh-go-root-bridge:start/end -->` 标记的说明写进 `~/.dsh/AGENTS.md`：
通道类型、uid、调用方式（`rb exec/list/read/write/stat/rm/mkdir`）、`host:` 前缀规则、何时不该用。
重复执行只替换自己那段；面板里可一键「移除说明」。

## 命令行

容器内已装 `rb`（`/usr/local/bin/rb`，软链到 `/root/bin/rb`）：

```sh
rb ping                                  # 打印 id
rb exec 'id'
rb list host:/data/adb
rb read host:/data/adb/ksu/log/dmesg.log | tail
rb write host:/data/local/tmp/x - < x    # 内容走 stdin
rb stat host:/path / rb mkdir host:/path / rb rm host:/path
```

路径默认落在容器 rootfs；宿主真实路径加 `host:` 前缀（`/data`、`/system`、`/sdcard`、`/proc`…）。

## KSU 模块 `dsh_rootbridge`（v1.4）

源码在 `module/`，打包好的 `dsh_rootbridge-1.4.zip` 可直接在 KSU 管理器安装，然后重启手机。

- **rootfs 自动探测**：扫 `/data/data/*/files/runtime/rootfs`、`/data/user/*/*/files/runtime/rootfs`，按 `bin/bash` / `opt/dsh` / `rb_token` 命中；uid/gid 用 `stat` 现取，换包名或开工作资料也不用改脚本
- **token**：`/data/adb/dsh/bridge/token`（24 字节随机，0600），每小时同步一份进容器 `root/.dsh/rb_token`，容器重建后自动恢复
- **审计**：`audit.log` 记录时间与命令前 200 字符，超 512 KB 自动截断；`service.log` 记启动/退出，超 256 KB 截断
- **执行保护**：`timeout 300`、输出上限 8 MB、临时文件 `trap` 清理
- **状态文件**：`/data/adb/dsh/status` 写 pid、端口、rootfs、版本、handler 与 token 的 md5，诊断面板直读
- **自愈**：`nc` 退出后 2 秒重启；`restart.sh` 供面板一键重启；`__RB_SYNC__` 让容器在 token 失配时请宿主重推一份（只写文件、不回传 token），daemon 收到 `__RB_DENY__` 会自动重试一次

## 全自动（v1.3 起）

装完两样东西之后不需要再点任何按钮：

| 环节 | 谁来做 |
|---|---|
| `rb` 命令铺到 `/root/bin/rb` + `/usr/local/bin/rb` | 插件加载时自动写（内容变了才重写） |
| daemon 常驻 + 掉线重拉 | 插件每小时守一次；`daemon/start.sh` 监督器永不放弃（退避最长 60s） |
| daemon 找不到 root 时 | 常驻等待，每 10 秒轮询 rootd / adb / 内核通道，谁先可用就接谁 |
| token 同步（容器重建、换包名） | 模块 `service.sh` 每 2 秒对齐一次；失配时 daemon 还会发 `__RB_SYNC__` 让宿主重推 |
| 旧目录清理 | 开机自动跑 `tidy()` |
| 会话说明块 | 插件加载时写入 `~/.dsh/AGENTS.md` |

唯一的一次人工动作：**装模块后重启一次手机**（KernelSU 只在开机时执行模块脚本），之后开机即用。

## 目录规范（v1.2 起）

宿主侧只留两处，其余历史路径开机自动清理：

```
/data/adb/dsh/                      # 本插件全部数据（0700）
├── bridge/
│   ├── token                       # 24 字节随机，0600，每小时同步进容器
│   ├── handler.sh                  # nc 连接处理器（每次开机从模块目录同步）
│   ├── restart.sh                  # 面板「重启 rootd」调用
│   ├── tidy.sh                     # 面板「整理目录」调用
│   ├── status                      # pid / port / layout / rootfs / version / md5
│   ├── audit.log                   # 时间 + 命令前 200 字符（512 KB 轮转）
│   ├── service.log                 # 启动/退出（256 KB 轮转）
│   └── tidy.log                    # 清理记录（64 KB 轮转）
└── tmp/                            # 上传暂存，1 天以上自动清
```

开机时 `service.sh` 会：迁移旧 `token` → 删除 `/data/adb/dsh_rb`、`/data/adb/dshrb`、
`/data/adb/dsh_rootbridge`、`/data/adb/dsh_rootd` 等遗留目录 → 清 `/data/local/tmp/.rb_*`。
`/data/adb/modules/dsh_rootbridge` 是 KernelSU 规定的模块位置，无法搬动，属正常。

## 安装

```sh
# 插件（手机本机引擎用 web profile）
dsh plugin --profile web add dsh-go-root-bridge

# 或直接装 tarball
dsh plugin --profile web add /path/dsh-go-root-bridge-1.3.0.tgz
```

模块：KSU 管理器 → 模块 → 从本地安装 `dsh_rootbridge-1.4.zip` → 重启手机。

装完在「引擎」页检查：`daemon.log` 首行应为
`{"bridge": "online", "uid": 0, "backend": "rootd", …}`。

## 排障

| 现象 | 处理 |
|---|---|
| `rb` 报 `ConnectionRefused` | rootd 没起：面板「重启 rootd」/「整理目录」/「同步 token」；仍不行就重启手机（模块服务会自起） |
| 诊断面板「47200 监听」红 | 同上；或看 `/data/adb/dsh/bridge/service.log` 最后几行 |
| `backend: "adb"` | rootd 不可用，走了 adb 兜底；配对表单可重新连 |
| `reboot: errno 38` | 正常现象，reboot 超级调用是 KSU ≤1.x 通道，3.x 已移除；不影响 rootd |

## 安全

- rootd 只监听 `127.0.0.1`，token 鉴权，不回显 token；模块目录 `0700`，token `0600`
- unix socket `0600`；容器内的调用仍走 Agent 的审批层
- 插件不上传任何密钥；诊断只含权限元数据与命令前缀

## License

MIT
