#!/usr/bin/env node

import * as NodeModule from "node:module";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { fromYaml } from "@t3tools/shared/schemaYaml";

import rootPackageJson from "../package.json" with { type: "json" };
import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };
import {
  assertStagedPathWithinStageDir,
  createBuildConfig,
  createStagePatchedDependencies,
  createStageWorkspaceConfig,
  pruneOnnxBindings,
  readWorkspaceConfig,
  resolveClerkPasskeyNativeArtifacts,
  resolveDesktopBuildIconAssets,
  resolveDesktopProductName,
  resolveDesktopRuntimeDependencies,
  resolveDesktopWebAssetBrand,
  resolveKeyringNativeArtifacts,
  resolveMergedStageDependencies,
  resolvePackageManagerUserAgent,
  STAGE_INSTALL_ARGS,
  stageCursorSdkPlatformPackages,
} from "./build-desktop-artifact.ts";
import { applyWebBrandAssets } from "./apply-web-brand-assets.ts";
import { resolveCatalogDependencies } from "./lib/resolve-catalog.ts";

class MacosLinuxBuildError extends Schema.TaggedError<MacosLinuxBuildError>()(
  "MacosLinuxBuildError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

const encodeYaml = Schema.encodeEffect(fromYaml(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const runCommand = Effect.fn("buildMacosZipOnLinux.runCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Record<string, string | undefined>;
    readonly verbose: boolean;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const proc = ChildProcess.make(command, [...args], {
    cwd: options.cwd,
    ...(options.env ? { env: options.env } : {}),
    stdout: options.verbose ? "inherit" : "pipe",
    stderr: options.verbose ? "inherit" : "pipe",
  });
  const exitCode = yield* spawner.exitCode(proc);
  if (exitCode !== 0) {
    return yield* new MacosLinuxBuildError({
      reason: `Command failed (${String(exitCode)}): ${command} ${args.join(" ")}`,
    });
  }
});

const resolveGitCommitHash = Effect.fn("buildMacosZipOnLinux.resolveGitCommitHash")(function* (
  repoRoot: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .string(ChildProcess.make("git", ["rev-parse", "HEAD"], { cwd: repoRoot }))
    .pipe(
      Effect.map((out) => out.trim()),
      Effect.orElseSucceed(() => ""),
    );
});

const findUnexpectedElfFiles = Effect.fn("buildMacosZipOnLinux.findUnexpectedElfFiles")(function* (
  rootDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const elfFiles: Array<string> = [];
  const stack: Array<string> = [rootDir];

  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const name of yield* fs.readDirectory(current)) {
      const fullPath = path.join(current, name);
      const info = yield* fs.lstat(fullPath);
      if (info.type === "SymbolicLink") continue;
      if (info.type === "Directory") {
        stack.push(fullPath);
        continue;
      }
      if (info.type !== "File" || info.size < 4n) continue;
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* fs.open(fullPath, { flag: "r" });
          const header = new Uint8Array(4);
          const read = yield* handle.read(header);
          return read === 4 ? header : undefined;
        }),
      );
      if (
        bytes !== undefined &&
        bytes[0] === 0x7f &&
        bytes[1] === 0x45 &&
        bytes[2] === 0x4c &&
        bytes[3] === 0x46
      ) {
        elfFiles.push(path.relative(rootDir, fullPath));
      }
    }
  }
  return elfFiles;
});

const buildMacosZipOnLinux = Effect.fn("buildMacosZipOnLinux")(function* (input: {
  readonly buildVersion: string;
  readonly resourceMonitor: string;
  readonly appleSpeech: string;
  readonly iconIcns: string;
  readonly outputDir: string;
  readonly rcodesign: string | undefined;
  readonly verbose: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const arch = "arm64" as const;

  const distDirs = {
    desktopDist: path.join(repoRoot, "apps/desktop/dist-electron"),
    desktopResources: path.join(repoRoot, "apps/desktop/resources"),
    serverDist: path.join(repoRoot, "apps/server/dist"),
  };

  for (const requiredPath of [
    distDirs.desktopDist,
    distDirs.desktopResources,
    distDirs.serverDist,
    path.join(distDirs.serverDist, "client/index.html"),
    input.resourceMonitor,
    input.appleSpeech,
    input.iconIcns,
  ]) {
    if (!(yield* fs.exists(requiredPath))) {
      return yield* new MacosLinuxBuildError({
        reason: `Missing required build input: ${requiredPath}`,
      });
    }
  }

  const webAssetBrand = resolveDesktopWebAssetBrand(input.buildVersion);
  yield* applyWebBrandAssets(webAssetBrand, "apps/server/dist/client");
  yield* Effect.log(`[macos-on-linux] Applied ${webAssetBrand} web client branding.`);

  const workspaceConfig = yield* readWorkspaceConfig();
  const workspaceCatalog = workspaceConfig.catalog ?? {};
  const workspaceOverrides = workspaceConfig.overrides ?? {};
  const workspacePatchedDependencies = workspaceConfig.patchedDependencies ?? {};
  const workspaceAllowBuilds = workspaceConfig.allowBuilds ?? {};

  const resolvedOverrides = resolveCatalogDependencies(
    workspaceOverrides,
    workspaceCatalog,
    "apps/desktop",
  );
  const resolvedServerDependencies = resolveCatalogDependencies(
    serverPackageJson.dependencies,
    workspaceCatalog,
    "apps/server",
  );
  const resolvedDesktopRuntimeDependencies = resolveDesktopRuntimeDependencies(
    desktopPackageJson.dependencies,
    workspaceCatalog,
  );
  const stageDependencies = resolveMergedStageDependencies({
    platform: "mac",
    serverDependencies: resolvedServerDependencies,
    desktopDependencies: resolvedDesktopRuntimeDependencies,
    arch,
    fffNodeVersion: serverPackageJson.dependencies["@ff-labs/fff-node"],
  });
  const stagePatchedDependencies = createStagePatchedDependencies(
    workspacePatchedDependencies,
    stageDependencies,
  );

  const stageRoot = yield* fs.makeTempDirectoryScoped({
    prefix: "t3code-macos-linux-stage-",
  });
  const stageAppDir = path.join(stageRoot, "app");
  const stageResourcesDir = path.join(stageAppDir, "apps/desktop/resources");
  const stageProdResourcesDir = path.join(stageAppDir, "apps/desktop/prod-resources");

  yield* fs.makeDirectory(path.join(stageAppDir, "apps/desktop"), { recursive: true });
  yield* fs.makeDirectory(path.join(stageAppDir, "apps/server"), { recursive: true });
  yield* fs.copy(distDirs.desktopDist, path.join(stageAppDir, "apps/desktop/dist-electron"));
  yield* fs.copy(distDirs.desktopResources, stageResourcesDir);
  yield* fs.copy(distDirs.serverDist, path.join(stageAppDir, "apps/server/dist"));

  // Stage prebuilt macOS-native assets extracted from upstream's official macOS release.
  const iconAssets = resolveDesktopBuildIconAssets(input.buildVersion);
  yield* fs.copyFile(
    path.join(repoRoot, iconAssets.macIconPng),
    path.join(stageResourcesDir, "icon.png"),
  );
  yield* fs.copyFile(input.iconIcns, path.join(stageResourcesDir, "icon.icns"));

  const stagedResourceMonitorDir = path.join(stageResourcesDir, "resource-monitor");
  const stagedResourceMonitor = path.join(stagedResourceMonitorDir, "t3-resource-monitor");
  yield* fs.makeDirectory(stagedResourceMonitorDir, { recursive: true });
  yield* fs.copyFile(input.resourceMonitor, stagedResourceMonitor);
  yield* fs.chmod(stagedResourceMonitor, 0o755);

  const stagedAppleSpeechDir = path.join(stageResourcesDir, "apple-speech");
  const stagedAppleSpeech = path.join(stagedAppleSpeechDir, "t3-apple-speech");
  yield* fs.makeDirectory(stagedAppleSpeechDir, { recursive: true });
  yield* fs.copyFile(input.appleSpeech, stagedAppleSpeech);
  yield* fs.chmod(stagedAppleSpeech, 0o755);

  yield* fs.copy(stageResourcesDir, stageProdResourcesDir);

  const buildConfig = yield* createBuildConfig(
    "mac",
    "dir",
    input.buildVersion,
    false,
    false,
    undefined,
    undefined,
    false,
    arch,
  );
  // Linux cannot rebuild darwin native modules or invoke Apple's codesign inside @electron/fuses.
  // Darwin prebuilds are fetched via supportedArchitectures, and signing runs after packing.
  buildConfig.npmRebuild = false;
  if (Array.isArray(buildConfig.files)) {
    buildConfig.files = [...buildConfig.files, "!**/node_modules/node-pty/prebuilds/linux-*/**/*"];
  }
  if (typeof buildConfig.electronFuses === "object" && buildConfig.electronFuses !== null) {
    buildConfig.electronFuses = {
      ...(buildConfig.electronFuses as Record<string, unknown>),
      resetAdHocDarwinSignature: false,
    };
  }

  const stagePackageJson = {
    name: "t3code",
    version: input.buildVersion,
    buildVersion: input.buildVersion,
    t3codeCommitHash: yield* resolveGitCommitHash(repoRoot),
    private: true,
    packageManager: rootPackageJson.packageManager,
    description:
      "T3 Code is an open-source desktop app for coding agents. Work with your existing agent subscriptions, review code changes, and run commands in your projects. Connect from desktop, web, or mobile to continue working remotely.",
    license: "MIT",
    homepage: "https://t3.codes",
    author: "T3 Tools",
    main: "apps/desktop/dist-electron/boot.cjs",
    build: buildConfig,
    dependencies: stageDependencies,
    devDependencies: {
      electron: desktopPackageJson.dependencies.electron,
    },
  };

  yield* fs.writeFileString(
    path.join(stageAppDir, "package.json"),
    `${yield* encodeJson(stagePackageJson)}\n`,
  );

  // Disable node-pty source build on Linux so darwin-arm64 prebuilds are used without ELF leakage.
  const stageWorkspaceConfig = createStageWorkspaceConfig({
    platform: "mac",
    arch,
    allowBuilds: { ...workspaceAllowBuilds, "node-pty": false },
    patchedDependencies: stagePatchedDependencies,
    overrides: resolvedOverrides,
  });
  yield* fs.writeFileString(
    path.join(stageAppDir, "pnpm-workspace.yaml"),
    yield* encodeYaml(stageWorkspaceConfig),
  );
  if (Object.keys(stagePatchedDependencies).length > 0) {
    yield* fs.copy(path.join(repoRoot, "patches"), path.join(stageAppDir, "patches"));
  }

  const localVpBin = path.join(repoRoot, "node_modules/.bin/vp");
  const vpBin = (yield* fs.exists(localVpBin)) ? localVpBin : "vp";

  yield* Effect.log("[macos-on-linux] Installing staged darwin-arm64 production dependencies...");
  yield* runCommand(vpBin, [...STAGE_INSTALL_ARGS], { cwd: stageAppDir, verbose: input.verbose });

  // Stage pnpm-nested darwin-arm64 native binaries beside their loaders (mirrors build-desktop-artifact.ts).
  {
    const clerkEntry = yield* fs.realPath(
      path.join(stageAppDir, "node_modules", "@clerk", "electron-passkeys", "index.js"),
    );
    const clerkDir = yield* assertStagedPathWithinStageDir(
      stageAppDir,
      path.dirname(clerkEntry),
      "stage Clerk passkey native binaries",
    );
    const clerkRequire = NodeModule.createRequire(clerkEntry);
    for (const artifact of resolveClerkPasskeyNativeArtifacts("mac", arch)) {
      const sourcePath = clerkRequire.resolve(artifact.packageName);
      yield* fs.copyFile(sourcePath, path.join(clerkDir, artifact.binaryFileName));
    }

    const keyringEntry = yield* fs.realPath(
      path.join(stageAppDir, "node_modules", "@napi-rs", "keyring", "index.js"),
    );
    const keyringDir = yield* assertStagedPathWithinStageDir(
      stageAppDir,
      path.dirname(keyringEntry),
      "stage keyring native binaries",
    );
    const keyringRequire = NodeModule.createRequire(keyringEntry);
    for (const artifact of resolveKeyringNativeArtifacts("mac", arch)) {
      const sourcePath = keyringRequire.resolve(
        `${artifact.packageName}/${artifact.binaryFileName}`,
      );
      yield* fs.copyFile(sourcePath, path.join(keyringDir, artifact.binaryFileName));
    }
  }

  yield* pruneOnnxBindings(stageAppDir, "mac", arch);
  yield* stageCursorSdkPlatformPackages(
    path.join(stageAppDir, "node_modules"),
    path.join(stageProdResourcesDir, "cursor-sdk"),
  );

  const buildEnv: Record<string, string | undefined> = { ...process.env };
  buildEnv.npm_config_user_agent = resolvePackageManagerUserAgent(rootPackageJson.packageManager);
  buildEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  for (const key of [
    "CSC_LINK",
    "CSC_KEY_PASSWORD",
    "APPLE_API_KEY",
    "APPLE_API_KEY_ID",
    "APPLE_API_ISSUER",
  ]) {
    delete buildEnv[key];
  }
  for (const [key, value] of Object.entries(buildEnv)) {
    if (value === "") delete buildEnv[key];
  }

  yield* Effect.log(
    `[macos-on-linux] Packing macOS arm64 .app via electron-builder (version=${input.buildVersion})...`,
  );
  yield* runCommand(
    vpBin,
    [
      "exec",
      "--filter",
      "@t3tools/desktop",
      "--",
      "electron-builder",
      "--projectDir",
      stageAppDir,
      "--mac",
      "--arm64",
      "--publish",
      "never",
    ],
    { cwd: repoRoot, env: buildEnv, verbose: input.verbose },
  );

  const productName = resolveDesktopProductName(input.buildVersion);
  const appBundleName = `${productName}.app`;
  const macOutDir = path.join(stageAppDir, "dist", "mac-arm64");
  const appBundlePath = path.join(macOutDir, appBundleName);

  for (const expected of [
    appBundlePath,
    path.join(appBundlePath, "Contents/Resources/app.asar"),
    path.join(appBundlePath, "Contents/Resources/icon.icns"),
    path.join(appBundlePath, "Contents/Resources/resource-monitor/t3-resource-monitor"),
    path.join(appBundlePath, "Contents/Resources/apple-speech/t3-apple-speech"),
  ]) {
    if (!(yield* fs.exists(expected))) {
      return yield* new MacosLinuxBuildError({
        reason: `Packaged macOS app is missing expected file: ${expected}`,
      });
    }
  }

  const leakedElf = yield* findUnexpectedElfFiles(appBundlePath);
  if (leakedElf.length > 0) {
    return yield* new MacosLinuxBuildError({
      reason: `Unexpected Linux ELF binaries in macOS bundle:\n  ${leakedElf.join("\n  ")}`,
    });
  }

  if (input.rcodesign) {
    yield* Effect.log(`[macos-on-linux] Ad-hoc signing ${appBundleName} via rcodesign...`);
    yield* runCommand(input.rcodesign, ["sign", appBundlePath], {
      cwd: macOutDir,
      verbose: input.verbose,
    });
  }

  yield* fs.makeDirectory(input.outputDir, { recursive: true });
  const outputZip = path.join(input.outputDir, `T3-Code-${input.buildVersion}-arm64.zip`);
  yield* fs.remove(outputZip, { force: true }).pipe(Effect.ignore);

  yield* Effect.log(`[macos-on-linux] Creating ${outputZip} (preserving symlinks)...`);
  yield* runCommand("zip", ["-ry", "-q", outputZip, appBundleName], {
    cwd: macOutDir,
    verbose: input.verbose,
  });

  yield* Effect.log(`[macos-on-linux] Done: ${outputZip}`);
});

const cli = Command.make("build-macos-zip-on-linux", {
  buildVersion: Flag.String("build-version"),
  resourceMonitor: Flag.String("resource-monitor"),
  appleSpeech: Flag.String("apple-speech"),
  iconIcns: Flag.String("icon-icns"),
  outputDir: Flag.String("output-dir").pipe(Flag.optional),
  rcodesign: Flag.String("rcodesign").pipe(Flag.optional),
  verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      yield* buildMacosZipOnLinux({
        buildVersion: flags.buildVersion,
        resourceMonitor: path.resolve(flags.resourceMonitor),
        appleSpeech: path.resolve(flags.appleSpeech),
        iconIcns: path.resolve(flags.iconIcns),
        outputDir: path.resolve(
          Option.getOrElse(flags.outputDir, () => path.join(repoRoot, "release")),
        ),
        rcodesign: Option.getOrUndefined(flags.rcodesign)
          ? path.resolve(Option.getOrUndefined(flags.rcodesign)!)
          : undefined,
        verbose: flags.verbose,
      });
    }),
  ),
);

if (import.meta.main) {
  Command.run(cli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
