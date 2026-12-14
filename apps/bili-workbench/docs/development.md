# Bili 扩展开发文档（代号 `bili-workbench`）

> 状态：规划中，尚未写代码
> 目录代号：`bili-workbench`（正式名待定，见附录 A）
> 最后更新：2026-10-26

---

## 1. 一句话定位

把 B 站从「平台推什么就看什么」变成「按你自己的分类管理、回看、收听和备份」：UP 标签、收藏标签、首页净化、快捷键、无限历史、音乐模式、单视频下载，全部本地优先。

**边界（明确不做）：**

- **下载只做「当前账号本来就能正常播放的单条视频」**，用于个人备份；不做批量爬取、不做直播/番剧整季、不做内置媒体库（成品只是浏览器下载列表里的普通 mp4，不是扩展内的离线缓存）
- 不绕过大会员、地区限制、付费内容（不提供「解析」「解锁」入口）
- 不做自动关注 / 取关 / 点赞 / 评论（账号风险 + 平台对抗）
- 不上传任何用户数据，不做账号体系，不做云同步（至少首发不做）
- 首页净化只做页面级隐藏，不拦截网络请求（见 6.3）

---

## 2. 功能范围与优先级

| 模块 | MVP 范围 | 后续 | 优先级 |
| --- | --- | --- | --- |
| UP 标签 | 本地给 UP 打多标签；视频页/空间页展示；标签筛选 | 规则自动打标、批量应用、标签颜色 | P0 |
| 收藏标签 | 本地给收藏视频打多标签；按标签筛选；导出 JSON | 与站内收藏夹联动、批量操作 | P0 |
| 无限历史 | 本地记录观看进度；列表/搜索/筛选；续播 | 按会话统计、年度报告 | P1 |
| 首页净化 | 隐藏推广卡片/换一换广告；开关 + 白名单 | 自定义规则、误伤反馈 | P1 |
| 快捷键 | 可配置；冲突检测；避开播放器原生键 | 分页面作用域 | P2 |
| 音乐模式 | 收藏夹 → 队列；音频模式迷你播放器 | 标签歌单、后台播放研究 | P2 |
| 视频下载 | 单条视频选清晰度下载；音视频自动合成为 mp4；下载队列 + 失败重试 | 字幕/封面打包、历史与标签联动 | P2 |

### 2.1 每个功能的「完成」定义

- **UP 标签**：在关注列表和视频页能给同一个 UP 打/改/删标签，刷新后仍在；标签只存在本地。
- **收藏标签**：能给收藏夹里的视频打标签并按标签筛出结果；不改动站内收藏夹结构。
- **无限历史**：看过的视频自动出现，刷新/重启浏览器后仍在；能按标题/UP/日期检索并一键续播。
- **首页净化**：首页推广卡片被隐藏，普通推荐不受影响；关掉开关立刻恢复。
- **快捷键**：用户改键后立即生效，且不会被页面输入框/播放器抢走。
- **音乐模式**：选一个收藏夹即可连续播放其中的音频，能上一首/下一首/暂停/切循环。
- **视频下载**：在视频页选一个清晰度，下载完成后得到一个能直接用系统播放器打开、音画同步的 mp4；中途取消/失败能从头重试，不残留半截文件。

---

## 3. 关键约束（B 站侧）

这一节是「动手前必须先验证」的清单。标注 **待验证** 的条目，实施前要用真实账号在真实页面跑一遍，不能按文档假设直接写。

1. **不要依赖 B 站私有 API 的稳定性**。web 端很多接口需要登录 Cookie（`SESSDATA`）和 WBI 签名（`w_rid` / `wts`），且会随前端版本变化。**能通过 DOM + 本地存储实现的，优先不用 API。**
2. **所有写操作默认不做**。收藏、关注、投币等写接口一律不碰；标签只写本地。这样既避开账号风险，也让功能不依赖登录态。
3. **站内历史是有限的**。`/x/web-interface/history/cursor` 一类的接口只能翻到近期记录，做不到「无限」。所以「无限历史」= **本地自己记**，不读写站内历史（待验证：接口分页上限）。
4. **音视频直链都有防盗链**。`*.bilivideo.com` / `*.szbdyd.com` 等 CDN 会校验 Referer / UA；扩展页面直接 `fetch` 音频流大概率 403，且浏览器不允许脚本随意伪造 `Referer`。**音乐模式 MVP 因此不做直链播放**（见 6.6）；**下载必须显式解决这一条**（见 6.7、4.4），不能指望「直接抓 URL 就能下」。
5. **取流地址要走 `playurl` + WBI 签名**（待验证）。DASH（`fnval=16`）返回的是**分离的视频流 + 音频流**（fMP4），不是成品 mp4；清晰度列表来自响应的 `accept_quality` / `accept_description`，**必须按当前账号实际拿到的档位渲染 UI**，不能写死 1080P/4K，也不能承诺「能下大会员清晰度」。
6. **合成是下载的主要工程量**。两条流要 mux 成 mp4 并保证音画同步；MVP 选 `mp4box.js`（纯 JS、增量写入），`ffmpeg.wasm` 留作兜底（体积 ~30MB、内存占用高、商店审核解释成本高）。**合流必须在扩展自己的上下文里做**（offscreen document 或扩展页），content script 不能直接落盘。
7. **大文件不能整段进内存**。1 小时 1080P 动辄 1–2GB，`Blob`/`ArrayBuffer` 全量缓存在 MV3 SW 里必然 OOM；MVP 必须边下边写（OPFS / `FileSystemWritableFileStream`），并设一个明确上限（建议单文件 ≤2GiB，约等于 1 小时 1080P；超出提示用外部工具，见 6.7）。
8. **首页 DOM 不是契约**。卡片类名会变；选择器必须集中管理，并配真实页面回归台。
9. **商店合规**：metadata 不得暗示 B 站官方 / 授权；图标不得使用 B 站官方 logo、小电视、2233 等官方形象；权限申请要逐条写清用途（参考 `apps/repoways/docs/chrome-store-host-permission-justification.md` 的写法）。下载功能的文案**只写「个人备份当前账号可播放的内容」**，不出现「破解」「解锁」「任意视频」「批量下载」这类表述，也不提供番剧/付费/DRM 内容入口。
10. **隐私**：全部数据本地；AMO 的 `data_collection_permissions.required` 首发写 `["none"]`。若将来加任何上报，必须单独披露并征得同意。

---

## 4. 技术方案

### 4.1 技术栈

- **WXT 0.21 + TypeScript**（与仓库另外两个 app 保持一致）
- **Vue 3**：设置面板、历史列表、音乐队列、下载面板这四个界面状态较多；in-page UI（标签 chips、下载菜单、迷你播放器）仍用 **shadow DOM + 原生 DOM/少量 Vue 挂载**，不引 Tailwind、不引外部 UI 库
- **构建目标**：Chrome MV3 + Edge（同一产物）+ Firefox MV2（WXT 双目标）
- **下载/合流**：`mp4box.js`（Apache-2.0，增量解析 + 生成 fMP4，体积几十 KB）优先；`ffmpeg.wasm` 只在 mp4box 处理不了的编码组合上兜底，且不进首发包
- **落盘**：Chromium 用 offscreen document + OPFS（`navigator.storage.getDirectory()`）分批写；Firefox MV2 的背景页长驻，同样走 OPFS，最后用 OPFS `File` 建 blob URL（**不要把所有分片拼成一个内存 `Blob`**，大文件会炸）
- **包名（临时）**：`@extensions/bili-workbench`

> 如果最终选择 vanilla TS：只有「设置面板 + 历史 + 音乐队列」会明显吃亏，建议至少这部分保留 Vue；不要为了轻量把三块复杂界面手写成命令式 DOM。

### 4.2 上下文与消息

```
content scripts (bilibili.com)
  ├─ home.ts       首页净化
  ├─ video.ts      历史记录 / UP 标签 / 快捷键 / 迷你播放器 / 下载入口
  ├─ space.ts      关注列表、收藏夹页的标签 UI
  └─ shared        标签查询、设置订阅、shadow UI 挂载
        │  runtime.sendMessage（下载若走候选 B，另开 port 回传分片）
        ▼
background (SW)  ←→  storage / IndexedDB（历史、下载任务）
        │  chrome.offscreen.createDocument / runtime.connect
        ▼
offscreen document（Chromium，仅下载时创建）
  取 playurl → 拉两条 DASH 流 → OPFS 分片写 → mp4box 合流 → 自己调 downloads API 交付
        ▲
        │
sidepanel (Vue)  设置、历史、音乐队列、下载队列
```

- 消息统一前缀 `biliworkbench:`（定名后改，首发前必须定稿；上架后改存储键/消息名前缀都要写迁移）。
- 历史写入走 background 单点，避免多个标签页并发写 IndexedDB 冲突。
- 设置变更用 `storage.watch` 广播到所有 content script（参考 Prelook 的 `applySettings` 模式）。
- **下载必须是「background 编排 + offscreen 干活」**：MV3 SW 会被随时回收，不能承载长任务；`URL.createObjectURL` 在 SW 里也不可用。任务状态（进度、已写入字节、重试次数）由 background 写 IndexedDB，offscreen 只负责当前这一个任务的数据面。
- **从哪儿发 `fetch` 是下载的第一个 spike**（M0.5）：候选 A 是 offscreen/扩展页直连 CDN + DNR 改写 `Referer`（必要时补 `Origin`），候选 B 是 content script 在 bilibili.com 页上下文 `fetch`、再经 port 把 `ArrayBuffer` 分片回传。A 更干净但依赖 CDN 放行与 DNR 能力；B 的 Referer 天然正确，但要验证页面 CSP 的 `connect-src` 与跨域 CORS。**没验过之前不要把其中任何一条写进实现。**
- **offscreen 的创建理由写 `reasons: ['BLOBS']`**：我们需要的就是 blob URL（合流完成后的成品）；`createDocument` 的 `reasons` 是审核会看的字段，别乱填 `WORKERS`。
- Firefox MV2 没有 offscreen：背景页本身可长驻，直接在那里做同样的事；`WebRequest` + `webRequestBlocking` 改写 Referer 是 MV2 的既有能力。

### 4.3 存储

| 数据 | 位置 | 理由 |
| --- | --- | --- |
| 设置 | `storage.local` | 小、需要 watch |
| UP 标签 / 收藏标签 | `storage.local` | 条目量中等（万级以内），需要简单查询 |
| 观看历史 | **IndexedDB** | 可能到十万级，`storage.local` 默认配额不够 |
| 音乐队列 | `storage.session` 或内存 | 会话级状态，不需要长期保存 |
| 下载任务 | **IndexedDB** | 进度要跨 SW 重启存活，需要频繁小写入 |
| 下载中临时文件 | **OPFS**（`downloads-tmp/`） | 边下边写，不能进 `storage.local`；完成或取消后必须删除 |

- **不申请 `unlimitedStorage` 作为默认**：先用 IndexedDB + 定期清理（默认保留 12 个月 / 5 万条，可配）。如果实测仍不够，再评估是否加权限并写商店说明。
- 标签数据要提供 **导出/导入 JSON**，避免用户换浏览器丢数据。
- **下载临时文件是配额风险点**：OPFS 与站点共享 origin 配额，写之前先 `navigator.storage.estimate()`，剩余空间不足直接拒绝并提示；取消/失败/完成后统一走 `removeTmp()`，启动时扫一遍 `downloads-tmp/` 清掉孤儿文件（SW 被回收会留下半截）。

### 4.4 权限（目标：最小集）

| 权限 | 用途 | 能否避免 |
| --- | --- | --- |
| `storage` | 设置/标签 | 不能 |
| `sidePanel` | Chrome 侧边栏 | 若改用独立 options 页可去掉 |
| host `*://*.bilibili.com/*` | content script 注入 | 不能 |
| `contextMenus` | 右键「打标签 / 加入队列」 | MVP 可去掉 |
| `unlimitedStorage` | 大历史 | 先不用，见 4.3；**若 OPFS 配额挡住下载再评估** |
| `downloads` | 把合成好的 mp4 交给浏览器下载列表（进度/暂停/取消由浏览器管） | 不能；`<a download>` 只适合小文件，也没有下载项管理与失败回调 |
| `offscreen` | Chromium 上跑合流/落盘的长任务 | 不能（SW 不能长驻，也没有 blob URL） |
| `declarativeNetRequest` + CDN host 权限 | Chromium 上改写 `Referer` / 补 `Origin` 过防盗链 | 若 spike 证明 content script 直连可行则去掉 |
| `webRequest` + `webRequestBlocking` + CDN host 权限 | Firefox MV2 的同一件事 | 不能（MV2 侧用 webRequest 最直接；别假设 DNR 在 MV2 目标上可用） |

- **CDN host 权限按需申请**：`playurl` 返回的域名不止一个（`*.bilivideo.com`、`*.szbdyd.com`、`*.mcdn.bilivideo.cn` 等），首发不要一次性索取全部；在用户点「下载」时申请当前这批 origin，拒绝就退回「用外部工具下载」的提示。`chrome.permissions.request` 需要用户手势，所以必须挂在点击处理里。**两个目标的键名不同**：Chromium 用 `optional_host_permissions`，Firefox MV2 用 `optional_permissions`（把 host 模式直接写进数组），写错了表现为「申请时永远弹不出来」。
- **下载相关的权限只在真正提供下载的构建里出现**：manifest 用 `defineManifest` 的 `env.browser` 分支写，`SPECS` 的 chrome / firefox 两条分别断言（`offscreen` 只该在 chrome、`webRequest`/`webRequestBlocking` 只该在 firefox；两边都不该出现 `unlimitedStorage`，除非确实加了）。
- 每加一条权限都要写进商店的权限说明，措辞就按 6.7 的口径（个人备份、当前账号可播放），不能写「下载任意视频」。

Manifest 形状在 `scripts/check-manifest.mjs` 的 `SPECS` 里登记（chrome + firefox 两条）；没有条目 CI 会直接红。

---

## 5. 数据模型

```ts
// storage.local
type UpTag = {
  mid: number;
  name?: string;          // 冗余存一份，展示用
  tags: string[];
  note?: string;
  updatedAt: number;
};

type FavTag = {
  bvid: string;
  title?: string;
  upMid?: number;
  folderId?: number;      // 来源收藏夹，可为空
  tags: string[];
  updatedAt: number;
};

type Settings = {
  enabled: boolean;
  feedCleanup: {
    enabled: boolean;
    hidePromoted: boolean;
    hideCarouselAds: boolean;
  };
  shortcuts: Record<string, string>;   // action -> 组合键
  history: {
    enabled: boolean;
    retainDays: number;                // 0 = 永久
    maxRecords: number;
  };
  music: {
    defaultFolderId?: number;
    autoplayNext: boolean;
  };
  download: {
    enabled: boolean;
    maxQuality: number;                  // playurl 的 quality id，0 = 账号可用的最高档
    preferCodec: 'avc' | 'hevc' | 'av1'; // 兼容性优先用 avc
    filenameTemplate: string;            // {title} / {up} / {bvid}
    maxFileBytes: number;                // 默认 2 GiB，超出直接拒绝并提示
    concurrency: 1 | 2;                  // 同时下载数，默认 1（带宽与内存都吃紧）
  };
};

// IndexedDB
type WatchSession = {
  id: string;             // `${bvid}:${startedAt}`
  bvid: string;
  cid?: number;
  title: string;
  upMid?: number;
  upName?: string;
  position: number;       // 秒
  duration: number;       // 秒
  startedAt: number;
  updatedAt: number;
  completed: boolean;
};

// IndexedDB
type DownloadTask = {
  id: string;                 // `${bvid}:${cid}:${createdAt}`
  bvid: string;
  cid: number;
  title: string;
  upName?: string;
  cover?: string;
  qualityId: number;
  qualityLabel: string;       // 来自 accept_description，不强转成「1080P」
  videoCodec?: string;
  audioCodec?: string;
  totalBytes?: number;
  receivedBytes: number;
  state: 'queued' | 'preparing' | 'downloading' | 'muxing' | 'saving' | 'done' | 'failed' | 'canceled';
  error?: string;
  outputName?: string;        // 交给浏览器的建议文件名
  downloadId?: number;        // chrome.downloads 的 id，用于「打开所在文件夹」与等待完成
  createdAt: number;
  updatedAt: number;
};
```

**去重规则**：同一 `bvid` 在 30 分钟内重复上报合并为一条会话；超过 30 分钟算新会话。列表默认按「最近观看」聚合显示，展开可看会话历史。

**下载任务的身份是 `bvid + cid`**：同一视频的不同分 P 是两个任务；`cid` 优先从页面 `__INITIAL_STATE__` 取（视频页本来就有），取不到才回落到 `view` 接口。任务终态（`done` / `failed` / `canceled`）保留 7 天供排查，之后由清理任务删除；临时文件不等清理，任务一结束就删。

---

## 6. 模块设计

### 6.1 UP 标签

- **入口**：
  - 视频页：UP 名旁边加一枚「标签」按钮 / chips（shadow DOM）
  - 关注列表页：每个 UP 卡片上显示已有标签，支持就地编辑
  - 侧边栏：标签总览、按标签筛 UP
- **数据**：`mid → tags[]`，只写本地。
- **「自动打 tag」的三种可能定义（待拍板）**：
  1. **规则匹配**：用户配置「名字/签名包含 X → 打 Y」「属于分区 Z → 打 W」，对新关注和已有列表批量应用（推荐，纯本地、可解释）
  2. **从 B 站元数据推导**：读取 UP 的分区/认证/粉丝数等，按阈值打标（需要 API，稳定性差）
  3. **AI 分类**：把 UP 名/签名/代表作标题发给模型（涉及外发数据，默认不做）
- **不做**：自动关注、自动取关、把标签写回 B 站（站内没有这个能力）。
- **风险**：关注列表页是 SPA，翻页/切 tab 要重新挂载；用幂等 `ensure()` + `MutationObserver`（照 RepoWays 的经验，别绑 `turbo:load` 这类单点事件）。

### 6.2 收藏标签

- **入口**：收藏夹页面每个视频卡片；视频页的收藏按钮附近。
- **数据**：`bvid → tags[]`，可选记录 `folderId`。
- **关键取舍**：不改站内收藏夹结构（不调写接口），标签是「本地叠加层」。这样不会触发风控，也不会因为站内收藏夹限制而失败。
- **功能**：多标签交集/并集筛选、批量打标、按标签导出、从标签生成音乐队列。
- **与 BiliShelf 的差异**：对方做「替代收藏夹 + 本地收藏 + 全文检索」，我们做「站内收藏之上的轻量标签层」，不迁移、不接管收藏数据。

### 6.3 首页净化

- **只做页面级隐藏**：CSS `display:none` + `MutationObserver` 增量处理，不用 `declarativeNetRequest` 拦请求。
- **规则集中在 `utils/selectors.ts`**：每条规则带 `id`、`selector`、`reason`、`lastVerified`；改版时只改这一个文件。
- **开关粒度**：推广卡片 / 换一换广告 / 动态页广告，各自独立开关。
- **误伤兜底**：提供「这一条不该隐藏」的临时白名单（按 bvid 或 DOM 特征），并记录到本地供排查。
- **回归**：保存一份真实首页 HTML fixture（脱敏），用 `test/repro-home.html` 跑选择器命中数量；真实页面另有人工 checklist。

### 6.4 快捷键

- 只在 `bilibili.com` 生效；默认使用 `Alt+` 前缀，避开播放器原生键（space / ←→ / ↑↓ / F / D / M / W / [ ]）。
- 触发前判 `isEditableTarget()`（input / textarea / select / contenteditable / button），避免抢输入。
- 冲突检测：设置面板里实时提示「与 B 站原生键冲突」和「与其他扩展冲突无法检测」。
- 建议动作：
  - `Alt+T` 给当前视频打标签
  - `Alt+H` 打开历史面板
  - `Alt+M` 切换音乐模式
  - `Alt+B` 显示/隐藏首页推荐流（临时专注）
- 实现用 `window` 捕获阶段 + `{ capture: true }` 对象写法（Prelook 的教训：裸 `true` 会被 `ctx.addEventListener` 展开成 `{}`，捕获丢失）。

### 6.5 无限历史

- **采集**：视频页 `timeupdate` 节流 5s、`pause`、`visibilitychange→hidden`、`beforeunload` 各上报一次；只上报 `position > 5s` 的记录。
- **写入**：content → background → IndexedDB；background 做 30 分钟合并与配额清理。
- **展示**：侧边栏历史页；按日期分组、按 UP/标签筛选、标题搜索；每条给「续播」按钮。
- **隐私**：只存本地；提供「清空全部」「删除单条」「导出 JSON」。
- **与站内历史的关系**：完全独立，不读站内接口，所以站内清空历史不会影响这里，反之亦然。
- **配额**：默认保留 12 个月或 5 万条，先到先删；设置里可改。

### 6.6 音乐模式

**MVP 方案：音频模式迷你播放器（推荐先做）**

- 用户在收藏夹里选一个文件夹 → 生成队列 → 在 B 站页面内用隐藏画面的 `<video>` 播放，配合 Media Session 显示歌名/封面/上一首/下一首。
- 队列存在 `storage.session`；切换视频时优先 SPA 导航到下一个 BV，避免整页刷新丢状态。
- 需要保持一个 bilibili 标签页存在；**不承诺关掉标签页后继续播放**。
- UI：右下角可收起的迷你播放器（shadow DOM），显示封面/标题/进度/循环模式。

**研究项：直链音频（MVP 不做）**

- `/x/player/wbi/playurl` 返回的 DASH 里有纯音频流，但需要 WBI 签名 + 登录态，且 CDN 有 Referer 校验；扩展页面无法自由伪造 Referer，绕行方案（DNR 改头 / background 代理）会扩大权限并增加商店审核风险。
- 如果将来要做，先单独写 spike：验证「在 bilibili.com 页面上下文 fetch 音频 → 传给扩展页面播放」是否可行，再决定是否值得。

**音乐模式明确不做**：站内缓存、离线播放、歌词抓取（暂无稳定来源）。下载是独立模块（6.7），音乐模式不依赖它；将来若要把已下载的 mp4 当本地音源，是单独的改动，不要顺手把两套播放链路缠在一起。

### 6.7 视频下载

**目标**：把「当前账号本来就能正常播放的单条视频」存成一个可离线播放的 mp4，用于个人备份。**不是**批量下载器，**不是**付费/地区内容的解锁工具。

**入口**：

- 视频页操作栏（收藏/分享旁边）加一枚下载按钮，点击展开清晰度菜单（shadow DOM，样式与 6.1 的标签按钮同一套）；
- 侧边栏「下载」tab：任务列表、进度、取消/重试、打开所在文件夹；
- 快捷键 `Alt+D`（可配置）触发同一个菜单。

**流程**：

1. **取参数**：从页面 `__INITIAL_STATE__` 读 `bvid` / `aid` / `cid` / 标题 / UP 名；读不到再走 `view` 接口。**不写任何接口**。
2. **签名**：`/x/web-interface/nav` 取 `wbi_img` 的 `img_key` / `sub_key`，按 WBI 的 mixin key 表算 `w_rid` / `wts`（`wts` 用当前秒）。算法要点：`raw = img_key + sub_key` → 按 64 项置换表重排后取前 32 位作 mixin key → 参数按 key 排序、value 过滤 `!'()*` → `md5(query + mixin_key)` 得 `w_rid`。**置换表按公开实现整段复制，不要手打**（同仓库那条「内联不透明字符串只能整段复制」的教训）。key 缓存 12 小时，失败就重取一次。**未登录（`nav` 返回 `-101`）直接提示「请先登录 B 站」，不再请求 playurl**——匿名取流拿不到完整档位，硬试只会得到误导性的「不支持」。
3. **取流**：`/x/player/wbi/playurl` 带 `bvid`、`cid`、`fnval=16`、`fnver=0`、`fourk=1`。**清晰度列表只能来自响应的 `accept_quality` / `accept_description`**（两个数组按下标一一对应），与用户设置取交集；用户选的档位不在列表里就回落到最高可用档。响应里同时有 `dash.video[]` 与 `dash.audio[]`（**待验证**：字段名与是否总是分离）。视频流按 `codecid` 选，默认 `7`（AVC）；音频优先 AAC（`30280` 192k / `30232` 132k），**FLAC（`30251`）不进 MVP**。
4. **建任务**：background 写 `DownloadTask`（`queued`），按 `concurrency` 顺序起。同一 `bvid+cid` 已在队列里就不重复建，直接把面板滚到那条任务。
5. **拉流**：offscreen 逐个 `fetch` 视频流与音频流（Range 分段、每段 4–8MB），边收边写 OPFS 的 `downloads-tmp/<taskId>/video.m4s` / `audio.m4s`。网络错误按响应里的 `backupUrl` / `backup_url` 换域名重试（最多 2 次），再失败就把任务标 `failed`。
6. **合流**：`mp4box.js` 分别解析两条流的 init + 分片，把 sample 写进一个输出（`StreamTarget` 的增量回调，边合边写 `output.mp4`），**不要 `getBuffer()` 全量拼**——那是把整个文件塞进内存。输出是 fragmented MP4，现代播放器都能直接播。
7. **交付**：用最终文件的 OPFS `File` 建 blob URL，**在 offscreen 里**调 `downloads.download({ url, filename, saveAs: false })`（`chrome.*` / `browser.*` 同一套）；文件名按 `filenameTemplate` 生成（去掉 `\/:*?"<>|`、截断到 120 字符）。下载项进浏览器自己的下载列表，用户可以随时暂停/取消，这部分不要再造一套。
8. **收尾**：**blob URL 的生命周期必须覆盖整个下载**——用 `downloads.onChanged` 等到该 `downloadId` 变成 `complete` / `interrupted`，再 `revokeObjectURL` 并关闭 offscreen。提前销毁 offscreen 会让下载中途失败（URL 失效）。收尾后删掉整个 `downloads-tmp/<taskId>/`；`canceled` / `failed` 同样删。

**边界与取舍**：

- **只支持 DASH 双流**（视频 + 音频分离）。响应里只有 `durl`（老视频、部分投稿）时：单段 mp4 可以直接下；FLV 或多段需要拼接的，MVP 明确提示「暂不支持，请用外部工具」，不引 ffmpeg.wasm 首发。
- **不做断点续传**：MVP 失败后整条重下（Range 续传要处理 CDN 分片边界与签名过期，收益不抵复杂度）。浏览器下载那一段的暂停/续传由 `downloads` 自己负责。
- **不做批量**：收藏夹/历史列表里不给「全选下载」。这是商店审核与平台关系的高风险点，也是隐私卖点的对立面。
- **不做番剧 / 付费 / 直播 / 互动视频**：playurl 拿不到或需要额外凭证的内容一律不提供入口，也不做「解析」按钮。UI 上只说「当前账号可播放的内容」。
- **清晰度不夸口**：不写「支持 4K/8K」，只显示 `accept_description` 返回的档位；账号没有的档位根本不出现。
- **首次下载弹一次说明**：用途是个人备份、请遵守平台条款与著作权法；勾选「不再提示」存设置。文案不写「破解」「解锁」。
- **内存与配额**：单文件默认上限 2GiB（可配），超限在建任务时就拒绝；临时文件峰值约为成品的 2 倍（两条输入流 + 合成输出），`navigator.storage.estimate()` 剩余空间 < **2.5×** 预估大小时也拒绝。下载中 `receivedBytes` 每 1s 落一次库，SW 被回收后重启能接着显示进度（但任务本身会失败，见上一条「不做断点续传」）。
- **编码兼容**：默认优先 `avc1`（H.264），因为部分播放器不认 HEVC/AV1；设置里允许改，但 UI 要标注「可能无法播放」。
- **文件名模板**：默认 `{up} - {title} [{bvid}]`，避免同名覆盖；模板只做字面替换，不做正则。

**已知风险**：

- WBI 的 mixin key 表会变；把它放在 `utils/wbi.ts` 顶部单独一张表，并写一条「表对不上时接口返回 -403，先更新这张表」的排查注释。
- CDN 的 Referer/UA 校验随时可能收紧；`fetch` 返回 403 时不要直接报「网络错误」，要提示「可能是防盗链策略变化，请反馈」并带上任务 id。
- 合流结果可能在某些播放器上音画不同步（DASH 的 `timescale` / `presentationTimeOffset` 没对齐）；回归台要有一条固定的时长/音轨断言（见第 10 节）。

### 6.8 设置面板

- 形态：**侧边栏**（Chrome `side_panel` / Firefox `sidebar_action`），因为历史、音乐队列、下载队列都需要常驻入口。
- 需要手写 `action: {}`（没有 popup 时工具栏图标靠它），图标点击在 background 里 `setPanelBehavior` / `sidebarAction.open`，照 Prelook 的 `bindIconToPanel()` 写法。
- 页面：`tab` = 标签 / 历史 / 音乐 / 下载 / 设置。下载 tab 同时承担任务列表与下载设置（清晰度上限、编码偏好、文件名模板、并发数、单文件上限）。
- i18n：`browser.i18n`，`_locales/en` + `zh_CN`；`default_locale` 跟仓库一致用 `en`（en 是唯一不能缺的）。
- 样式：全局 CSS + 令牌（深浅色），参考 Prelook sidepanel；组件样式密集时再拆 scoped。

---

## 7. 目录结构（拟）

```
apps/bili-workbench/
  wxt.config.ts
  package.json                 # @extensions/bili-workbench
  .release-it.json             # 3 行指针，extends 根配置
  tsconfig.json
  entrypoints/
    background.ts              # 消息中枢、历史写入、下载编排、面板绑定
    content/
      home.ts                  # 首页净化
      video.ts                 # 历史采集、UP 标签、快捷键、迷你播放器、下载入口
      space.ts                 # 关注列表 / 收藏夹标签 UI
    offscreen/                 # Chromium only：拉流 + 合流 + 落盘（Firefox 走背景页）
      index.html
      main.ts
    sidepanel/
      index.html
      main.ts
      App.vue
      style.css
  components/                  # TagEditor / HistoryList / MusicQueue / DownloadPanel / ShortcutRecorder
  utils/
    storage.ts                 # 设置 + 标签 + 默认值/夹取
    history.ts                 # IndexedDB 封装、合并、清理
    tags.ts                    # 标签增删改查、筛选
    music.ts                   # 队列状态机
    selectors.ts               # 首页净化规则表
    shortcuts.ts               # keymap、冲突检测
    page.ts                    # 页面类型判定、URL 解析
    i18n.ts                    # browser.i18n 薄封装
    shadow.ts                  # shadow host 创建/销毁
    wbi.ts                     # WBI 签名（mixin key 表放顶部）
    playurl.ts                 # 取流：参数、档位、backupUrl、错误映射
    download.ts                # 任务状态机、OPFS 读写、队列与并发
    mux.ts                     # mp4box.js 增量合流（唯一依赖 mp4box 的文件）
    filename.ts                # 文件名模板 + 非法字符处理
  public/_locales/
    en/messages.json
    zh_CN/messages.json
  assets/
    logo.svg                   # 母版
    logo.webp                  # auto-icons 输入
  docs/
    development.md             # 本文件
    chrome-store-permission-justification.md  # 上架前补，含下载权限
  test/
    repro-home.html
    repro-video.html
    repro-space.html
    repro-download.html         # 下载流程回归台（mock playurl + 本地小样本流）
    fixtures/                   # 回归用 2s fMP4 样本，必须进 zip.excludeSources
```

> `utils/menu.css` 这类 `?raw` 内联样式要放在 `utils/` 而不是 `entrypoints/`，否则会被 WXT 当成独立 CSS 入口。

> 下载相关依赖只有一个 `mp4box`（`package.json` 的 dependencies，不是 devDependencies）；`ffmpeg.wasm` 首发**不装**。`entrypoints/offscreen/` 只在 Chromium 产物里被引用，但目录存在就会进构建——Firefox 产物里多一个没人打开的页面可接受，别为它写条件入口。

---

## 8. 里程碑

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| M0 | 脚手架 + manifest + 双语词条 + CI 门禁 | `pnpm build` / `verify:locales` / `verify:manifest` 全绿 |
| M0.5 | **下载可行性 spike**（6.7 的 1–5 步，不接 UI） | 真实账号拿到两条 DASH 流并落盘一个 10s 样本；确定 `fetch` 走 offscreen 还是 content script，记录 Referer 方案与失败码 |
| M1 | UP 标签（本地 CRUD + 视频页/关注页展示） | 真实页面刷新后标签仍在；不触发任何写接口 |
| M2 | 收藏标签（CRUD + 筛选 + 导出） | 收藏夹页可按标签筛出结果；导出 JSON 可再导入 |
| M3 | 无限历史（采集 + 列表 + 续播） | 10 条以上记录跨重启保留；可按标题/UP 搜索 |
| M4 | 首页净化（三条规则 + 开关 + 白名单） | 推广卡片隐藏、普通推荐不受影响；关开关立即恢复 |
| M5 | 快捷键（可配置 + 冲突检测） | 改键生效；输入框内不触发 |
| M6 | 视频下载 MVP（单视频 + 档位 + 合流 + 任务队列） | 普通 / 分P / 1 小时以上各下一条，成品音画同步、可离线播放；取消与失败都不残留临时文件 |
| M7 | 音乐模式 MVP（音频模式 + 队列） | 收藏夹连续播放 10 首以上；上一首/下一首/循环可用 |
| M8 | 上架准备 | 图标、截图、隐私说明、下载权限 justification、landing |

> M0.5 是**独立的一步**，不是 M6 的一部分：它要回答的是「这条路到底能不能走」，失败的话下载功能整体退回「只做外部工具链接」，不要让 UI 先长出来。

---

## 9. 仓库接入清单

按 `AGENTS.md` 的「新插件接入清单」逐条走，这里只列本项目特有的：

1. `apps/bili-workbench/package.json` 包名 `@extensions/bili-workbench`；`postinstall` 跑 `wxt prepare`
2. 根 `package.json` 注册 `dev/build/zip/compile/landing:bili-workbench`（各带 `:firefox`）
3. `release-it.config.mjs` 的 `APPS` 表登记这个 app（没有条目发版直接报错）
4. `scripts/check-manifest.mjs` 的 `SPECS` 写 chrome + firefox 两条形状
5. `_locales/en` + `zh_CN` 同步补齐（`pnpm verify:locales`）
6. `zip.artifactTemplate` 与 `zip.sourcesTemplate` 不能写成同一条字符串
7. auto-icons：`assets/logo.webp` 是构建输入，`logo.svg` 是可编辑母版，两份都进仓库
8. landing 等上架前再建；`verify:landing` 会自动发现
9. CI 会跑 `compile` / `lint` / `build` / `build:firefox` / `verify:*`

**下载功能带来的额外项**：

- `package.json` 加 `mp4box` 到 `dependencies`；**不要**把 `ffmpeg.wasm` 顺手加进来（首发不用，包体积从 ~1MB 变成 ~30MB）
- `SPECS` 里给下载相关的 manifest 形状写断言：chrome 有 `offscreen`、有 `downloads`、有 `declarativeNetRequest`、`optional_host_permissions` 里包含 CDN 域名；firefox 有 `webRequest` + `webRequestBlocking`、有 `downloads`、**没有** `offscreen` 与 `declarativeNetRequest`。反向断言同样重要（比如「firefox 不该有 `offscreen`」），否则抄错一条就会静默多要权限
- 新增 `apps/bili-workbench/docs/chrome-store-permission-justification.md`（与 repoways 那份同构），逐条写 `downloads` / `offscreen` / `declarativeNetRequest` / CDN host 权限的用途，并明确「只处理当前账号可播放的内容、不批量」
- landing 首发文案**不出现下载卖点**或只写「个人备份」，不得出现「任意视频」「去水印」「破解会员」这类词；`verify:landing` 不查这个，靠人工过一遍
- 若 `test/` 里放了样本媒体，把它加进 `zip.excludeSources`（WXT 不看 `.gitignore`），别把样本随源码包交给审核方

**改名检查表**（正式名定稿后）：

- 目录 `apps/bili-workbench` → `apps/<newname>`
- `package.json` 的 `name`、根脚本、`release-it.config.mjs` 的 `APPS`、`SPECS` 条目
- 存储键前缀、消息前缀（**首发前必须定稿；上架后再改要写迁移**）
- `_locales` 文案、图标文件、docs 标题
- 改完跑一次 `pnpm install` 重建 workspace 链接

---

## 10. 测试与回归

仓库没有单元测试框架，沿用「回归台 + 机械检查」：

- **回归台**：`test/repro-home.html` / `repro-video.html` / `repro-space.html` / `repro-download.html`，mock `chrome.runtime` / `chrome.storage` / `chrome.i18n`，引用 `.output` 真实产物；每次构建后带 cache-buster 重跑。
- **首页 fixture**：脱敏的真实首页 HTML，断言每条选择器命中的卡片数量；选择器改版时先更新 fixture 再改规则。
- **历史**：用固定序列的 `timeupdate` 事件断言合并/去重/清理逻辑。
- **音乐队列**：纯状态机单测（可用 Node 脚本，不引测试框架）。
- **下载**（`repro-download.html`，不碰真实 CDN）：
  - 固定两份各 2 秒的 fMP4 样本（video-only / audio-only，放 `test/fixtures/`），mock `playurl` 返回本地 URL；
  - 断言合流结果能被 `mp4box` 重新解析出**恰好一条视频轨 + 一条音频轨**，且时长落在 2s ± 0.2s；
  - 断言取消后 `downloads-tmp/<taskId>/` 为空、`failed` 任务保留错误码、重试能重新走完；
  - 断言文件名模板把 `\/:*?"<>|` 全部替换掉，超长标题被截断到 120 字符；
  - 断言剩余配额不足时**不创建任务**，直接返回可读错误。
- **真实页面人工 checklist**：首页 / 视频页 / 关注列表 / 收藏夹 / 播放页各一遍，重点看 SPA 导航后 UI 是否重挂、深色模式、输入框内快捷键。下载另加一遍：不同清晰度、分P、长视频各下一条，用系统播放器确认音画同步与可拖动进度。
- **CI**：`pnpm compile && pnpm lint && pnpm build && pnpm build:firefox && pnpm verify:locales && pnpm verify:manifest`。回归台不进 CI（仓库惯例），但下载的合流与清理断言应该在 CI 外**每次改 `mux.ts` / `download.ts` 都跑**。

---

## 11. 待定问题（需要拍板）

1. **「自动打 tag」到底指什么**：规则匹配 / 站内元数据推导 / AI 分类？（建议选规则匹配，理由见 6.1）
2. **音乐模式能否接受「必须留一个 B 站标签页」**：如果可以，MVP 用音频模式；如果必须真后台播放，要先做直链 spike。
3. **历史保留策略**：默认 12 个月 / 5 万条是否合适？要不要默认永久？
4. **设置面板形态**：侧边栏 vs 独立 options 页（侧边栏成本是 `sidePanel` 权限 + Firefox `sidebar_action` 适配）。
5. **正式名**：见附录 A，`BiliDeck` 目前查重最干净、语义最贴多合一。
6. **首发是否覆盖 Firefox**：WXT 双目标是仓库惯例，但音乐模式的后台行为、以及下载的 `webRequest` 改写路径都需要单独验。
7. **是否需要导入/导出之外的同步能力**：默认不做云同步。
8. **下载的取流路径**：offscreen + DNR 改写 Referer，还是 content script 直连 + port 回传？（M0.5 spike 决定；它同时决定权限表的最终形状，见 4.4）
9. **单文件上限**：默认 2GiB（约 1 小时 1080P）够不够？如果实测大量超限，就得考虑 `unlimitedStorage` + OPFS，但那会多一条商店权限说明。
10. **老视频的 `durl` / FLV 要不要支持**：首发只做 DASH 双流；要覆盖老投稿就得引 ffmpeg.wasm 或自己拼 FLV，包体积与审核成本都会上一个台阶。
11. **下载入口的覆盖面**：只在视频页给按钮，还是历史/收藏列表也给？后者很容易被读成「批量下载」，倾向**只在视频页**。

---

## 附录 A：命名调研（2026-10-26）

查重口径：Chrome Web Store / Edge Addons / Firefox AMO 精确同名 + npm + GitHub org + GitHub 仓库名 + `.com` RDAP。商店搜索是模糊匹配，已用对照查询验证选择器有效（`bilibili` → 10 条、`biliscope` → 命中现有 listing、乱码词 → No search results）。

**可用（全部渠道无同名，`.com` 未注册）：**

| 名字 | 语义 | 适配度 |
| --- | --- | --- |
| BiliDeck | 控制台/甲板 + 磁带机（tape deck） | 最高：覆盖「工具台 + 音乐」 |
| BiliCrate | 唱片箱（crate digging） | 高：偏收藏 + 音乐 |
| BiliTrove | 宝库 | 中：偏收藏 + 历史 |
| BiliTrail | 足迹 | 中：偏历史 |
| BiliKeep | 留存 | 中：直白但泛 |

**已撞名，不要用：**

- `Super-Bili`：GitHub 已有同名开源扩展（★2，解锁大会员），用户原提案 `superbili` 因此不建议
- `BiliShelf`：AMO 已有（22 用户，收藏夹 + 自定义标签，功能直接重叠）
- `BiliVault`：GitHub 已有（B 站收藏夹 AI 自动分类）
- `BiliDesk`：GitHub 已有（★204 桌面客户端 + 多个同名）
- `BiliScope`：CWS / Edge 已上架，已做 UP 主备注和标签
- `Bili Pin`：Edge 已上架，置顶 UP 主

> 以上只能证明「商店/包名/仓库无同名」，不等于商标、域名、App 名 clear；上架前如需更稳，另做商标检索。

---

## 附录 B：竞品与差异

| 产品 | 重叠 | 我们的差异 |
| --- | --- | --- |
| BiliScope | UP 备注 / 标签 | 我们做自动规则 + 与收藏/历史/音乐打通 |
| BiliShelf | 收藏夹 + 自定义标签 | 我们不改站内收藏结构，只做轻量标签层 |
| BiliPlus | 首页净化 / 细节增强 | 我们净化只是其中一块，不做大而全 |
| Bilibili Evolved | 增强脚本套件 + 下载 | 我们是扩展而非用户脚本，聚焦「个人资料库」；下载只做单条备份，不做批量/番剧 |
| BewlyBewly | 首页重设计 | 我们不重做首页，只做过滤与整理 |
| 电梓播放器 | 音频模式 | 我们把音乐模式接在收藏夹和标签上 |
| 唧唧Down / BBDown / yt-dlp | 下载（桌面/CLI） | 它们覆盖批量、番剧、字幕；我们不抢这个场景，定位是「看的时候顺手存一条」，并明确建议批量需求用它们 |

**结论**：这个产品不是一个单点功能，而是「UP 标签 + 收藏标签 + 历史 + 音乐 + 净化 + 单条备份」的组合。名字和文案都应该表达「个人工作台 / 资料库」，不要用 `BiliTag`、`BiliTune`、`BiliDown` 这类单功能名把自己限定死；下载只作为能力之一出现在功能列表里，不做主打卖点。
