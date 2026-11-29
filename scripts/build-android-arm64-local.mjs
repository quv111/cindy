#!/usr/bin/env node
/**
 * Build a local Cindy Mobile ARM64 debug APK without depending on ignored,
 * hand-edited Expo Android files. Expo prebuild output stays generated; this
 * script reapplies the small standalone-bundle changes idempotently.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mobileClientBundleProcessEnv } from './shared/client-endpoint-build-env.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE = path.join(ROOT, 'apps', 'mobile');
const ANDROID = path.join(MOBILE, 'android');
const EXPECTED_PACKAGES = {
  cn: 'com.xd.cindycn',
  global: 'com.xd.cindy',
  dev: 'com.xd.cindydev',
};
const SOURCE_BUNDLE_MARKER = '// Cindy local ARM64 source-bundle support';

function fail(message, code = 1) {
  console.error(`错误：${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  let region;
  let prepareOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--region') {
      region = argv[++i];
    } else if (arg.startsWith('--region=')) {
      region = arg.slice('--region='.length);
    } else if (arg === '--prepare-only') {
      prepareOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/build-android-arm64-local.mjs --region cn|global|dev [--prepare-only]');
      process.exit(0);
    } else {
      fail(`未知参数：${arg}`);
    }
  }
  if (!Object.hasOwn(EXPECTED_PACKAGES, region)) {
    fail('必须显式指定 --region cn、--region global 或 --region dev。');
  }
  return { region, prepareOnly };
}

function run(command, args, options = {}) {
  console.error(`$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    stdio: 'inherit',
  });
  if (result.error) fail(`无法启动 ${command}：${result.error.message}`, 2);
  if (result.status !== 0) fail(`${command} 失败，退出码 ${result.status ?? 'unknown'}。`, result.status || 1);
}

function writeIfChanged(file, content) {
  if (content === fs.readFileSync(file, 'utf8')) return false;
  fs.writeFileSync(file, content);
  return true;
}

function ensureDebugBundle(gradle) {
  const bundleCommand = /^([ \t]*)bundleCommand\s*=\s*["']export:embed["'][ \t]*$/m;
  if (!bundleCommand.test(gradle)) {
    fail('Expo Android Gradle 模板中找不到 bundleCommand = "export:embed"，已停止以避免错误改写。');
  }
  if (!/^\s*debuggableVariants\s*=\s*\[\s*\]\s*$/m.test(gradle)) {
    gradle = gradle.replace(bundleCommand, '$&\n$1debuggableVariants = []');
  }
  return gradle;
}

function ensureSourceBundleGradle(gradle) {
  const sourceBundleBlock = /\/\/ ARM64 Android hosts cannot run the npm package's Linux x86-64 hermesc\.[\s\S]*?\n\}\n/m;
  if (sourceBundleBlock.test(gradle)) return gradle;
  if (gradle.includes(SOURCE_BUNDLE_MARKER)) {
    fail('发现不完整的本地源码 bundle 配置标记，已停止以避免叠加补丁。');
  }
  const insertionPoint = /\n\}\n\n\/\*\*\n \* Set this to true in release builds/;
  if (!insertionPoint.test(gradle)) {
    fail('Expo Android Gradle 模板结构与已知版本不符，未能安全加入 ARM64 源码 bundle 设置。');
  }
  return gradle.replace(
    insertionPoint,
    `\n}\n\n${SOURCE_BUNDLE_MARKER}
// ARM64 Android hosts cannot run the npm package's Linux x86-64 hermesc.
// For source bundles, keep Hermes as the runtime but skip build-time HBC compilation.
if ((findProperty('cindy.bundleJsSource') ?: 'false').toBoolean()) {
    react {
        enableHermesOnlyInVariants = ["release"]
        enableSoCleanup = false
    }
}

/**
 * Set this to true in release builds`,
  );
}

function findMainApplication() {
  const root = path.join(ANDROID, 'app', 'src', 'main', 'java');
  if (!fs.existsSync(root)) fail(`缺少生成的 Kotlin 源码目录：${root}`);
  const matches = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name === 'MainApplication.kt') matches.push(file);
    }
  };
  visit(root);
  if (matches.length !== 1) {
    fail(`预期找到一个 MainApplication.kt，实际找到 ${matches.length} 个。`);
  }
  return matches[0];
}

function ensureStandaloneHost(kotlin) {
  const assetSetting = 'jsBundleAssetPath = "index.android.bundle"';
  const devSupportSetting = 'useDevSupport = false';
  if (kotlin.includes(assetSetting) && kotlin.includes(devSupportSetting)) return kotlin;

  const invocation = /ExpoReactHostFactory\.getDefaultReactHost\(\s*([\s\S]*?)(\n[ \t]*)\)/m;
  const match = kotlin.match(invocation);
  if (!match) {
    fail('MainApplication.kt 中找不到 ExpoReactHostFactory.getDefaultReactHost 调用，未能安全设置离线 bundle。');
  }
  if (!match[1].includes('context = applicationContext') || !match[1].includes('packageList')) {
    fail('MainApplication.kt 的 ReactHost 参数与预期不符，未能安全设置离线 bundle。');
  }
  const closeIndent = match[2].slice(1);
  const argumentIndent = `${closeIndent}  `;
  const args = match[1].trimEnd().replace(/,\s*$/, '');
  const additions = [];
  if (!args.includes(assetSetting)) additions.push(`${argumentIndent}${assetSetting},`);
  if (!args.includes(devSupportSetting)) additions.push(`${argumentIndent}${devSupportSetting}`);
  if (additions.length === 0) return kotlin;
  const patchedArgs = [args, ...additions].join('\n');
  return kotlin.replace(invocation, `ExpoReactHostFactory.getDefaultReactHost(\n${patchedArgs}${match[2]})`);
}

function ensureLiblogExcluded(properties) {
  const key = 'android.packagingOptions.excludes';
  const lines = properties.split(/\r?\n/);
  const index = lines.findIndex((line) => line.trimStart().startsWith(`${key}=`));
  if (index < 0) return `${properties.replace(/\s*$/, '')}\n${key}=**/liblog.so\n`;
  const [prefix, raw] = lines[index].split(/=(.*)/s, 2);
  const values = raw.split(',').map((value) => value.trim()).filter(Boolean);
  if (!values.includes('**/liblog.so')) values.push('**/liblog.so');
  lines[index] = `${prefix}=${values.join(',')}`;
  return `${lines.join('\n').replace(/\n*$/, '\n')}`;
}

function validateGeneratedIdentity(region, gradle, kotlin) {
  const packageName = EXPECTED_PACKAGES[region];
  if (!gradle.includes(`namespace '${packageName}'`) || !gradle.includes(`applicationId '${packageName}'`)) {
    fail(`现有 android/ 工程不是 ${region} 身份（预期 ${packageName}）。为避免覆盖其原生配置，已停止；请在新的干净源码目录构建。`);
  }
  if (!kotlin.includes(`package ${packageName}`)) {
    fail(`MainApplication.kt 不属于 ${packageName}，已停止。`);
  }
}

function prepareAndroid(region, env) {
  if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
    fail('缺少 workspace 依赖；先按仓库要求在源码根目录安装锁文件中的依赖。', 2);
  }

  if (!fs.existsSync(ANDROID)) {
    const expoPackagePath = spawnSync(
      process.execPath,
      ['-e', "process.stdout.write(require.resolve('expo/package.json', { paths: [process.argv[1]] }))", MOBILE],
      { cwd: ROOT, env, encoding: 'utf8' },
    );
    if (expoPackagePath.status !== 0) fail('找不到 apps/mobile 所需的 Expo 依赖。', 2);
    const expoPackage = JSON.parse(fs.readFileSync(expoPackagePath.stdout, 'utf8'));
    const cliEntry = typeof expoPackage.bin === 'string' ? expoPackage.bin : expoPackage.bin?.expo;
    if (!cliEntry) fail('当前 Expo 包没有 expo CLI 入口。', 2);
    const cliPath = path.resolve(path.dirname(expoPackagePath.stdout), cliEntry);
    run(process.execPath, [cliPath, 'prebuild', '--platform', 'android', '--no-install'], { cwd: MOBILE, env });
  }

  const gradlePath = path.join(ANDROID, 'app', 'build.gradle');
  const propertiesPath = path.join(ANDROID, 'gradle.properties');
  if (!fs.existsSync(gradlePath) || !fs.existsSync(propertiesPath)) {
    fail('android/ 工程不完整，缺少 app/build.gradle 或 gradle.properties。');
  }

  let gradle = ensureDebugBundle(fs.readFileSync(gradlePath, 'utf8'));
  gradle = ensureSourceBundleGradle(gradle);
  const kotlinPath = findMainApplication();
  const kotlin = ensureStandaloneHost(fs.readFileSync(kotlinPath, 'utf8'));
  validateGeneratedIdentity(region, gradle, kotlin);
  const properties = ensureLiblogExcluded(fs.readFileSync(propertiesPath, 'utf8'));

  const changes = [
    writeIfChanged(gradlePath, gradle),
    writeIfChanged(kotlinPath, kotlin),
    writeIfChanged(propertiesPath, properties),
  ].filter(Boolean).length;
  console.log(changes
    ? `已幂等准备 Android 工程（更新 ${changes} 个生成文件）。`
    : 'Android 工程已符合本地 ARM64 bundle 配置，无需改写。');
}

function ndkHostCandidates() {
  const platform = os.platform();
  const arch = os.arch();
  // Termux reports Android as the host platform, but NDK host tools use Linux tags.
  const linuxHost = platform === 'linux' || platform === 'android';
  if (linuxHost && arch === 'x64') return ['linux-x86_64'];
  if (linuxHost && (arch === 'arm64' || arch === 'aarch64')) return ['linux-aarch64', 'linux-x86_64'];
  if (platform === 'darwin' && arch === 'x64') return ['darwin-x86_64'];
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'aarch64')) return ['darwin-arm64', 'darwin-x86_64'];
  fail(`不支持当前 NDK 构建主机：${platform}/${arch}。`, 2);
}

function resolveNdkHostTag(ndk) {
  for (const tag of ndkHostCandidates()) {
    const clang = path.join(ndk, 'toolchains', 'llvm', 'prebuilt', tag, 'bin', 'clang');
    if (!fs.existsSync(clang)) continue;
    const probe = spawnSync(clang, ['--version'], { stdio: 'ignore' });
    if (probe.status === 0) return tag;
  }
  fail('当前 SDK NDK 不含可执行的本机 host 编译器。Android/Termux 的 Linux ARM64 主机通常需要自行准备 ARM64 host overlay。', 2);
}

function checkJava17(env) {
  const prefix = env.PREFIX;
  if (!env.JAVA_HOME && prefix) {
    const candidate = path.join(prefix, 'lib', 'jvm', 'java-17-openjdk');
    if (fs.existsSync(path.join(candidate, 'bin', 'java'))) env.JAVA_HOME = candidate;
  }
  if (env.JAVA_HOME) env.PATH = `${path.join(env.JAVA_HOME, 'bin')}${path.delimiter}${env.PATH ?? ''}`;
  const version = spawnSync('java', ['-version'], { env, encoding: 'utf8' });
  const output = `${version.stdout ?? ''}\n${version.stderr ?? ''}`;
  if (version.status !== 0 || !/version "17\./.test(output)) fail('Android 构建需要 Java 17。', 2);
}

function checkRustAndroidTarget(env) {
  const rustc = spawnSync('rustc', ['--version'], { env, encoding: 'utf8' });
  const version = rustc.stdout.trim().match(/rustc (\d+)\.(\d+)/);
  if (rustc.status !== 0 || !version || Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < 88)) {
    fail('Mobile 原生模块需要 Rust 1.88 或更高版本。', 2);
  }
  const cargoNdk = spawnSync('cargo', ['ndk', '--version'], { env, encoding: 'utf8' });
  if (cargoNdk.status !== 0) fail('缺少 cargo-ndk；请先安装 Rust Android 构建工具。', 2);
  const libdir = spawnSync('rustc', ['--print', 'target-libdir', '--target', 'aarch64-linux-android'], {
    env,
    encoding: 'utf8',
  });
  if (libdir.status !== 0 || !fs.existsSync(libdir.stdout.trim())) {
    fail('Rust 缺少 aarch64-linux-android 标准库 target。', 2);
  }
}

function resolveAndroidPlatform(sdk, apiLevel) {
  const platforms = path.join(sdk, 'platforms');
  const candidates = [`android-${apiLevel}`, `android-${apiLevel}.0`];
  try {
    for (const name of fs.readdirSync(platforms)) {
      if (name.startsWith(`android-${apiLevel}.`) && !candidates.includes(name)) candidates.push(name);
    }
  } catch {
    // The error below includes the expected SDK location.
  }
  const match = candidates.find(name => fs.existsSync(path.join(platforms, name, 'android.jar')));
  if (!match) {
    fail(`缺少 Android ${apiLevel} SDK platform（已检查：${candidates.map(name => path.join(platforms, name, 'android.jar')).join('、')}）`, 2);
  }
  return path.join(platforms, match);
}

function preflight(env) {
  checkJava17(env);
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || path.join(os.homedir(), '.cccodroid', 'android-sdk');
  env.ANDROID_HOME = sdk;
  env.ANDROID_SDK_ROOT = sdk;
  const apiLevel = env.ANDROID_API_LEVEL || '37';
  if (!/^\d+$/.test(apiLevel)) fail(`无效的 ANDROID_API_LEVEL：${apiLevel}`, 2);
  resolveAndroidPlatform(sdk, apiLevel);
  const ndkVersion = env.ANDROID_NDK_VERSION || '27.1.12297006';
  const ndk = path.join(sdk, 'ndk', ndkVersion);
  if (!fs.existsSync(path.join(ndk, 'source.properties'))) {
    fail(`缺少 NDK ${ndkVersion}：${path.join(ndk, 'source.properties')}`, 2);
  }
  const clang = path.join(ndk, 'toolchains', 'llvm', 'prebuilt', resolveNdkHostTag(ndk), 'bin', 'clang');
  if (!fs.existsSync(clang)) {
    fail(`当前 NDK 没有可执行 host 编译器：${clang}`, 2);
  }
  checkRustAndroidTarget(env);
  return { sdk, ndk };
}

async function buildApk(region, env) {
  const { sdk } = preflight(env);
  const gradlew = path.join(ANDROID, 'gradlew');
  if (!fs.existsSync(gradlew)) fail(`缺少 Gradle wrapper：${gradlew}`, 2);
  const args = [
    '--no-daemon',
    '--console=plain',
    ':app:assembleDebug',
    '-PreactNativeArchitectures=arm64-v8a',
    '-Pcindy.bundleJsSource=true',
  ];
  const prefixAapt2 = env.PREFIX && path.join(env.PREFIX, 'bin', 'aapt2');
  if (prefixAapt2 && fs.existsSync(prefixAapt2)) {
    args.push(`-Pandroid.aapt2FromMavenOverride=${prefixAapt2}`);
  }
  console.log(`构建 ${region} / ${EXPECTED_PACKAGES[region]} / arm64-v8a Debug APK；使用内嵌 JS 源码 bundle。`);
  await new Promise((resolve, reject) => {
    const child = spawn(gradlew, args, {
      cwd: ANDROID,
      env: { ...env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk },
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Gradle 退出码 ${code ?? 'unknown'}`));
    });
  }).catch((error) => fail(`Gradle 构建失败：${error.message}`, 3));

  const apk = path.join(ANDROID, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
  if (!fs.existsSync(apk) || fs.statSync(apk).size === 0) fail(`Gradle 成功但 APK 不存在：${apk}`, 4);
  const hash = createHash('sha256').update(fs.readFileSync(apk)).digest('hex');
  console.log(`APK：${apk}`);
  console.log(`大小：${fs.statSync(apk).size} bytes`);
  console.log(`SHA-256：${hash}`);
  console.log('签名为本机 Debug 签名，不是商店发行签名。');
}

const { region, prepareOnly } = parseArgs(process.argv.slice(2));
const env = mobileClientBundleProcessEnv({ authRegion: region, baseEnv: process.env, repoRoot: ROOT });
prepareAndroid(region, env);
if (prepareOnly) {
  console.log('仅准备完成；未运行 Gradle。');
} else {
  await buildApk(region, env);
}
