# AGENTS.md

> **依赖与 API 原则**：为保证代码简洁和项目先进，引入新库前检查最新稳定版，旧依赖及时升级；优先采用平台新 API / 新方法，必须保留兼容手段时及时报告原因并给出建议。

当前项目处于 0.x 开发阶段，请以代码与架构实现的 **“干净、优雅”** 为首要目标，而不是兜底与向前兼容。公共接口均为 pre-stable，修改公共接口时必须同步所有消费者。

## 任务文档路由（动手前必读）

| 你要做的任务                                         | 必读文档                                                   |
| ---------------------------------------------------- | ---------------------------------------------------------- |
| 写新页面、改 UI/UX、组件样式或交互审计               | [docs/UI_GUIDELINES.md](docs/UI_GUIDELINES.md)             |
| 开发/修改内外部插件、manifest、Store、Slot、ZIP 打包 | [packages/core/sdk/README.md](packages/core/sdk/README.md) |
| 调整包边界、Bundle 组合、运行时服务或内核            | [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md)           |
| 发布 Web / APK / OTA 或编写更新说明                  | [docs/RELEASE.md](docs/RELEASE.md)                         |
| 产品定位与功能背景                                   | [README.md](README.md)                                     |

## 项目概览

酸橙盒（Orahako）使用 Next.js 16（静态导出 `output: "export"`、`distDir: "dist"`、`trailingSlash: true`）与 Capacitor 9 Android WebView，支持 OTA；Web PWA 部署在 EdgeOne Pages（`APP_BASE_PATH=/app`，Capacitor 为空）。默认应用按 `platform → academic → ysu` 组合纯数据 Bundle，不含教务运行时的非教务组合也能启动。

- **技术栈**：Next.js 16、React 19、Tailwind CSS v4、shadcn/ui、Zustand、自研插件微内核（`@orahako/sdk` + `@orahako/kernel`）、pnpm workspace。
- **格式**：Prettier 无分号、双引号、100 列、Tailwind 类排序；格式化改动与功能改动分开提交，提交前必须通过 `pnpm run format:check`。

## 常用命令

```bash
pnpm run dev                 # Next.js dev server
pnpm run build               # 静态导出到 dist/ + postbuild PWA shell
pnpm run typecheck           # next typegen + tsc --noEmit
pnpm run lint
pnpm run test                # Vitest
pnpm run verify-architecture
pnpm run format:check        # 提交前只读检查，必须通过

pnpm plugin pack <plugin-dir> [output.zip]   # API v1 打包 + Tailwind 隔离编译 + ZIP 校验
pnpm run build:packages                      # 构建 @orahako/{sdk,ui-primitives,academic-sdk,cli}
pnpm run publish:packages                    # 发布上述 4 个公共 npm 包
cd android && ./gradlew verifyNativeComposition testDebugUnitTest
scripts/deploy-website.sh                    # 构建 APP_BASE_PATH=/app 并部署 EdgeOne Pages
```

## 架构与 API 硬约束

- **包边界**：包内不得使用 `@/`、`next/*` 或跨包私有路径；插件之间不得导入运行时值（类型用 `import type`）；服务消费者通过 `inject`，非教务层与通用 Shell 不得依赖教务服务。
- **插件微内核与作用域**：`definePlugin({ manifest, inject, apply })` 只暴露声明服务；纯页面内置插件可通过 `defineLazyPlugin` 提供静态路由/导航并按需激活；注册与副作用必须挂在 `ctx.effect` 等作用域下，保证 `apply` 可重复运行。不轮询等待服务、不做双重强转。
- **高频 API 易错点**：
  - `defineStore` 使用 `init: () => ({ ... })`、`persist: { key, mode: "local" | "secure" }` 和对象形态 `actions`（**不是** `initialState`）；同版本持久化反序列化纯对象时会自动与 `init()` 浅合并补齐新增字段，0.x 阶段新增字段无需为了兜底而手写 `version` + `migrate`。
  - `slots.inject(name, callback)` 的回调是**无参函数** `() => { ... }`（不再传入 `slotCtx`）。
  - 原生能力在 manifest 中必须带 `native.` 前缀（如 `native.geolocation@1`，不是 `geolocation@1`）。
  - 外部网络访问必须在 manifest 中通过 `hosts` 声明固定域名（Web 代理白名单同步 `website/edge-functions/api/proxy.js`）；连接用户自行配置的外部服务器（如自托管服务）时声明 `customHosts: true` 并在 `ctx.http.send` 中使用 `transport: "direct"`（Web 端直连不经过代理，无需加入代理白名单）。
- **UI 与路由**：不新增 Next.js 业务文件路由，统一走 `ctx.router` / `ctx.navigation`。组件不接触 `ctx`、业务 React Context、`useSyncExternalStore` 或 `useSWR`，全部通过 `ui-renderer` 四份 Props 与 `@orahako/ui-primitives` 协作。具体视觉/交互规范见 [docs/UI_GUIDELINES.md](docs/UI_GUIDELINES.md)。
- **HTTP 与 Provider**：HTTP 中间件通过 `ctx.on("http/request" | "http/response")` 注册，会话使用 JS CookieJar；查询源由 `ctx.query` 提供，不在组件内独立请求或维护缓存。
- **外部 ZIP 与 Android**：外部 ZIP 必须声明 `apiVersion: 1`，ESM 仅允许相对路径与 `PLATFORM_MODULES`；不要提交 `dist/`、插件打包中间产物或 `website/public/app/`。新原生能力需同步 Kotlin 工厂、`native-companion.json`、模块 manifest、composition 白名单与插件清单。
- **改动与性能纪律**：
  - 新增缓存、in-flight Promise、定时器或模块级单例时，必须同步在 `reset` / `dispose` / 卸载路径成对清理；崩溃恢复与持久化边界不得为省 I/O 改为异步微任务。
  - 不为基准脚本或测试在生产代码中新增无真实调用方的 API；写依赖兼容前先核对 `node_modules` 锁定版本类型，0.x 重构契约时直接收紧必填项并删旧别名。
  - 外置/移除模块或改名后全仓库检索清理残留（含源码、测试与文档）；同包重复 UI 区块及时抽取共享组件；清理疑似冗余逻辑前用单测复核时序意图。

## 交付与提交前必检红线

1. **只提交自己改动的文件**：工作区存在无关未提交改动时，绝不顺手 `git add -A` 或带入无关文件。
2. **先跑验证再交付**：至少运行受影响的 `pnpm run test`、`pnpm run typecheck`、`pnpm run format:check`；涉及架构/公共导出/包边界时加跑 `pnpm run verify-architecture` 与 `pnpm run lint`；涉及 Android 时跑 `verifyNativeComposition testDebugUnitTest`。
3. **范围不偷懒**：做全局审计或统一样式改造时，覆盖全部内置插件以及移动端 + 桌面端，不以局部样本代替全局。
4. **插件发版勿忘版本号**：外部插件有实质改动准备发布时，记得同步递增 `manifest.json` 版本号并跑打包校验。
5. **统一英文提交信息**：commit 与 PR squash merge 统一使用英文 Conventional Commits（如 `feat(scope): ...`）；合并中文标题的 PR 时必须通过 `--subject` 指定英文提交标题。

## 社区回复建议（Issue / PR）

- 风格上建议中文简明直接、礼貌克制，先说明处理结论或进度（附 commit 或发版可用时机），结尾致谢。
- 建议不使用 Emoji，需要缓和语气或致谢时可偶尔使用轻量 kaomoji。
- 拒收或主线重做社区 PR 时，建议先肯定对方的思路与工作量，再简述架构取舍原因；若参考了对方实现，可在 commit 中标注 `Co-authored-by`。

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
