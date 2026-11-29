# coast-source-app-53 · 2026-11-29

- 恢复普通聊天列表，撤去主分区标题、嵌套卡片及外露管理按钮。
- 项目独立总览与详情；修正项目内新聊天的打开流程，保留项目指令与聊天归属。
- 外来分区直接在侧栏展开，三点菜单改名、移除、定向导入、上下排序；本机记住顺序和折叠状态，管理入口固定在列表末尾。
- 设置、侧栏管理和具体分区共用 RikkaHub 迁入流程；预览显示文件及消息总数、时区、全选、折叠说明和固定确认栏。
- 区分无时区、缺失和无法解析的原始时间；仅补全无时区时间，保留原有去重、附件校验及逐窗原子提交。
- 新增操作沿用主题色与圆角输入；移除项目/分区须确认，仅解除归属，不删正文。
- 自动检查与真实设备验收分别记录；真实设备的主题、窄屏、键盘、迁入续聊和备份恢复仍须验收。本轮不含通用格式迁移。

# coast-source-app-52 · 2026-11-29

- 聊天分区、独立项目及项目指令；保留全局共享记忆。
- RikkaHub ZIP/JSON 迁入及原件规范化；备份恢复新增聊天组织和删除来源标识。
- 新增界面采用主题色、圆角边界与整齐操作行。
- 通用格式迁移为后续批次；真实设备与备份仍须验收。

# Changelog

## v0.1.0-source — Initial source-available release

This release is derived from the current Elementera Coast production trees and sanitized for public source distribution.

- Preserves the PWA and Native application structure and user-facing layout.
- Removes private conversations, memories, visitor content, personal onboarding text, private visual identity, production credentials, production URLs, signing, updater, and release-distribution chains.
- Uses source-only Android identity `com.elementeracoast.source`, versionCode `1`, versionName `0.1.0-source`.
