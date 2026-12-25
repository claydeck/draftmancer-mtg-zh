# Draftmancer MTG 中文卡图与文本替换脚本 (MTGCH)

用于 [Draftmancer](https://draftmancer.com/) 的 Tampermonkey / Violentmonkey 油猴脚本，结合 [Senryoku/Draftmancer](https://github.com/Senryoku/Draftmancer) 源码结构深度适配，调用 [MTGCH（大学院废墟）](https://mtgch.com/) 公开 v2 批量 API 自动将轮抽 / 现开 / 构筑区 / 放大预览 / `Alt` 规则文本弹窗替换为简体中文，并支持 **中国大陆直连镜像加速**（在请求前拦截 `cards.scryfall.io` 预加载，全量改走国内可访问的 `images.mtgch.com` 图床）。

## 一键安装

1. 确保浏览器已安装 **Tampermonkey（篡改猴）** 或 **Violentmonkey（暴力猴）** 扩展。
   - Chrome / Edge 若使用新版 Tampermonkey，请在浏览器扩展管理页开启「开发者模式」及用户脚本运行权限。
2. 点击下方链接即可自动弹出安装界面：
   - **[点击安装 draftmancer-mtg-zh.user.js](https://raw.githubusercontent.com/claydeck/draftmancer-mtg-zh/main/draftmancer-mtg-zh.user.js)**
3. 打开或刷新 `https://draftmancer.com/`：
   - 首次运行时若提示允许访问 `mtgch.com`，点击**始终允许**。
   - 页面右下角会出现 **`中`** 悬浮按钮，点击即可展开控制面板。

> **关于 Draftmancer 自带的语言选项**：
> - **大陆直连用户推荐保持 Draftmancer 为 `English`**：所有新旧系列（包括无中文卡图的单卡）都会被截胡并全量走 `images.mtgch.com` 加载，彻底脱离 `cards.scryfall.io`。
> - 设为 `简体中文` 时，老系列仍会请求 Scryfall 官方中文图，新系列由本脚本补齐。

## 主要功能

- **解决中国大陆直连卡图加载失败（v1.1.0）**：在 `document-start` 阶段拦截 `HTMLImageElement.prototype.src` 与 `setAttribute('src')`，在 Draftmancer 的 `vue-clazy-load` 预加载发请求前直接截胡并改用 `images.mtgch.com/zhs/`（无中文图或按 `` ` `` 预览英文时自动改用 `images.mtgch.com/sf/` 英文镜像图床），彻底解决卡背占位图卡死问题。
- **一包一次批量请求，极速出图**：每包 14~15 张牌合并为 1 次批量查询（约 200ms 整包变中文），不耽误倒计时选牌。
- **全模式与全布局适配**：完整适配补充包（`.booster`）、主备牌（`.deck` / `.sideboard`）、右键/中键高清放大弹窗（`.card-popup`，含衍生品/Token/融体关联卡 `.related-card-image`）、双面牌、翻转牌（`.layout-flip`）以及 Grid / Rochester / Minesweeper / Solomon / Winston / DraftLog 等全部模式。
- **汉化 Draftmancer 原生 `Alt` 规则文本弹窗**：按住 **`Alt`** 键时自动将 `.card-text-container` 中的英文牌名、类别和规则文本替换为 MTGCH 的最新中文 Oracle 文本，并保留 Scryfall 法术力 SVG 图标与斜体提示文本。
- **不冲突的原图预览键**：按住 **`` ` ``**（Tab 上方波浪键）临时查看英文原图，与 Draftmancer 原生 `Alt` 键完全互不冲突。
- **异画 / 无中文印刷自动回退**：当前印刷版本无中文卡图时，自动批量回退至同牌其他中文印刷版本。
- **IndexedDB 本地持久化缓存 + 限流队列**：已查卡牌本地缓存 30 天（含卡图、英文镜像与中文文本），同系列轮抽后续几包 0 请求秒出中文。

## 致谢与协议

- 中文卡图、英文镜像图床与中文 Oracle 文本由 [MTGCH（大学院废墟）](https://mtgch.com/api/v2/docs) 提供。
- 适配参考开源项目 [Senryoku/Draftmancer](https://github.com/Senryoku/Draftmancer)。
- 本项目基于 [MIT License](./LICENSE) 开源。
