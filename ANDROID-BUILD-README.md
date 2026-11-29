# Cindy Mobile Android ARM64 本地构建说明

## 交付范围

本源码包对应 Cindy 客户端源码基线：

- Git commit：`26dc3b91f42cb2a7d875a5face1834a6bbcc8fa3`
- 构建区域：`cn`
- Android applicationId：`com.xd.cindycn`
- versionName：`0.1.0`
- versionCode：`1`
- 目标 ABI：`arm64-v8a`
- APK 类型：Debug，使用本机构建的 Android debug signing，不是商店发行签名

这不是截至 2026-11-29 重新从远端 `main` 解析出的“最新远端提交”声明；它是本次选定并审查的源码基线。若要改用其他提交，必须重新执行完整构建和验收。

## 构建前提

构建必须在应用私有工作区或其他可执行的本地文件系统中完成，不能在 `/storage/emulated/0` 直接安装依赖或编译。需要：

- Node.js、npm/pnpm，以及锁文件对应的 workspace 依赖
- Java 17
- Android SDK platform 37
- Android NDK `27.1.12297006`
- Rust `1.88` 或更高版本
- `cargo-ndk`
- Rust target `aarch64-linux-android`
- Android ARM64 host 可执行的 NDK LLVM/CMake 工具

本机 Android ARM64 不能直接执行 npm 包中通常提供的 Linux x86-64 `hermesc`。构建脚本因此使用 Hermes runtime + JavaScript 源码 bundle：Debug APK 仍然把 `index.android.bundle` 和资源内嵌进去，但跳过 Debug 构建期的 Hermes bytecode 编译。

## 构建命令

在源码根目录执行：

```sh
node scripts/build-android-arm64-local.mjs --region cn
```

只准备或检查生成的 Android 工程而不运行 Gradle：

```sh
node scripts/build-android-arm64-local.mjs --region cn --prepare-only
```

脚本会：

1. 固定 `cn` 区域的生产构建环境；
2. 必要时运行 Expo Android prebuild；
3. 幂等设置 Debug 内嵌 bundle、离线 React Host 和源码 bundle 模式；
4. 只构建 `arm64-v8a`；
5. 使用本机 `aapt2` 覆盖不适用于 Android ARM64 主机的 Maven AAPT2（如果 `$PREFIX/bin/aapt2` 存在）；
6. 输出 APK 大小和 SHA-256。

脚本不写入 API key、token、keystore 或其他凭证，也不会安装 APK。

## 构建结果

APK 默认输出到：

```text
apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

生成的 `apps/mobile/android/`、Gradle 缓存、`node_modules/` 和构建输出不属于源码归档。源码归档中的脚本会在用户准备好依赖后重新生成 Android 工程。

## 重要复现限制

本次验证构建使用了当前设备已经存在的 workspace 依赖。依赖树中有部分绝对符号链接指向原始 checkout，且本机锁定的 pnpm 版本在 Android ARM64 上没有对应 native binary；因此本次源码包不是已经完成“解压后零准备即可独立复现”的证明。

复现时应在源码根目录重新安装锁定依赖，并确认安装结果没有指向其他 checkout 的绝对链接。若本机 pnpm 版本无法运行锁定的 native binary，应按仓库维护的包管理器兼容方式准备等效 pnpm，再运行构建脚本；不要把 `node_modules` 打包进交付物。

## 引擎边界

本 APK 包含的是 Mobile 端可运行的 UI、会话/连接层及 provider-neutral 的手机 Agent runtime 相关能力。完整 Cindy `maker-core`/`cindy-headless` 仍依赖 Node、宿主进程、MCP、桌面文件/数据库能力，未被宣称为已完整移植进 Android APK。需要完整工具宿主和桌面引擎时，应使用主机端引擎并由手机端连接。

## 尚未完成的运行验证

以下项目没有在本次交付中冒充已完成：

- 没有安装 APK；
- 没有在真实 Android 设备上冷启动并操作 UI；
- 没有在真实 16 KB page-size 系统上运行时验证；
- 没有使用正式发行 keystore 签名；
- 没有把当前选定基线描述为截至当前日期的远端最新版本。

当前 APK 静态验收尚未完成；实时状态与阻塞原因见同包中的 `ANDROID-APK-VERIFICATION.md`。只有在本轮源码成功生成 APK 后，才能把实际 SHA-256、签名、ZIP 完整性和 16 KB 对齐结果写入该文件。

## GitHub Actions 云端构建

手机无法执行本地 SDK 中的 Linux x86_64 NDK host 工具时，使用仓库工作流 `.github/workflows/android.yml`。它在 Ubuntu 24.04 上固定安装 Java 17、Node 22.19.0、Android API 35、Build Tools 35.0.0、NDK 27.1.12297006、CMake 3.22.1、Rust stable 的 `aarch64-linux-android` target 和 `cargo-ndk` 4.1.2，然后运行定向 Agent 测试、构建 `arm64-v8a` Debug APK，并上传 APK 和静态校验报告。API 35 仅作为云端编译平台；应用的 target SDK 和本机 API 37 构建路径不因此改变。

在 GitHub 手机端打开仓库的 **Actions → Android standalone Agent APK → Run workflow**，选择 `cn` 或 `global`。构建成功后，在对应运行记录的 **Artifacts** 下载 `cindy-<region>-android-arm64-debug`。工作流只上传 Debug APK 和校验报告，不包含 API key、token 或签名私钥。

GitHub Actions 的成功不等于真实手机端到端验收：下载并安装 APK 后，还需要在设备上进入本机 Agent、由用户输入模型配置、完成真实模型请求，并批准一次本地 workspace 工具调用。
