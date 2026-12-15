# osview helper

Croli 启动/注入辅助源码。仓库不跟踪二进制，首次使用先运行 `build.cmd` 生成运行时文件。

| 文件 | 作用 |
| --- | --- |
| `devicehook.cpp` | 编译为 `devicehook9.dll`：注入 Croli / croli-server 的 IAT hook（设备指纹读取、按 `spoof.json` 改写） |
| `launchinject.cpp` | 编译为 `launchinject.exe`：挂起启动 Croli 并先注入 DLL，再恢复进程 |
| `procwatch.cpp` | 编译为 `procwatch.exe`：50ms 轮询，向新出现的 Croli / croli-server 进程补注入 |
| `injector.cpp` | 编译为 `injector.exe`：给已运行进程注入 DLL，面板「Croli 观察」调用 |
| `start-all.cmd` | 网关启动时的入口：调用 `launchinject.exe`、启动 `procwatch.exe` |
| `build.cmd` | 使用 VS2022 BuildTools 编译上述源文件 |
| `spoof.json` | hook 配置；`proxyHide` 默认 `false`（保留系统代理），`reg` 默认空对象 |

## 编译

在已安装 VS2022 BuildTools 的环境中执行：

```bat
osview\build.cmd
```

生成：

```text
osview\devicehook9.dll
osview\launchinject.exe
osview\procwatch.exe
osview\injector.exe
```

源码含中文，编译必须带 `/utf-8`。

## 路径

网关默认查找仓库内的 `osview/`；Croli 可执行文件默认是
`D:\app\Croli\Croli.exe`。如果 Croli 安装在其他位置，可设置环境变量
`CROLI_EXE`，或修改 `config.json`：

```json
{
  "osview": { "dir": "D:\\path\\to\\osview" },
  "croli": {
    "start_cmd": "D:\\path\\to\\osview\\start-all.cmd",
    "croli_exe": "D:\\app\\Croli\\Croli.exe"
  }
}
```

原有机器的 `D:\app\Croli\_osview\start-all.cmd` 仍可通过 `croli.start_cmd` 直接指定。
