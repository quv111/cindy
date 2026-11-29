# Android APK 静态验收记录

## 当前状态（2026-11-29）

当前工作区没有由本轮账号隔离修复源码重新生成的 APK，因此本文件不提供当前 APK 的 SHA-256、签名、ZIP 完整性或 16 KB 对齐结论。`apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk` 若存在，也不能仅凭文件存在就视为本轮产物。

当前源码构建前置检查已执行：

- Android SDK API 37 已解析到设备上的 `android-37.0` platform 目录。
- 目标 NDK 为 `27.1.12297006`。
- 构建脚本已正确把 Android/Termux 主机映射为 NDK 的 Linux host 标签。
- 实际检查发现 NDK 只有 Linux x86_64 host 工具；当前 Android ARM64 设备无法执行其中的 `clang`，因此脚本终止并报告缺少可执行的本机 host 编译器。
- 终止发生在 Gradle 启动前，不是 Agent TypeScript 或 JavaScript bundle 编译错误。

复现命令：

```sh
node scripts/build-android-arm64-local.mjs --region cn
```

当前结果：未生成可验收的本轮 APK。需要提供可执行的 Linux ARM64 NDK host overlay，或在具备兼容 NDK host 工具的构建机上重新运行，然后再填写下方静态验收项。

## 目标身份（构建时应核对）

- 源码基线：`26dc3b91f42cb2a7d875a5face1834a6bbcc8fa3`
- 区域/包名：`cn` / `com.xd.cindycn`
- versionCode/versionName：`1` / `0.1.0`
- ABI：`arm64-v8a`
- 类型：Debug signing

该基线是本次选定版本，不等同于重新核验过的远端最新 Cindy Mobile 版本。

## 历史记录（不可作为当前交付证据）

此前曾有一份使用临时 ARM64 NDK overlay 的 APK 静态记录，包含 APK SHA-256、签名、ZIP CRC 和 ELF/ZIP 16 KB 对齐数字。该 APK 不是本轮隔离修复后重新构建的产物，且当前文件并未重新读取并核验对应 APK，所以这些历史数字故意不复制到当前验收结论中。

## 待 APK 生成后执行

- 核对包名、versionCode/versionName、Debug 签名和 ABI；
- 核对 ZIP CRC 与 APK SHA-256；
- 检查所有 `.so` 的 ELF `PT_LOAD` 至少 16 KB 对齐；
- 检查 native ZIP entry 的未压缩状态和数据偏移 16 KB 对齐；
- 将实际 APK、实际日志和实际校验结果写入本文件；
- 单独完成真实 Android 冷启动、模型请求、审批工具调用和 16 KB 系统运行验证。

未安装、未提交、未推送、未发布。该手机 runtime 也不被描述为完整 Cindy `maker-core`/`cindy-headless` 主机引擎。
