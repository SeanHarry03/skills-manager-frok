# Skills Manager · Fork 更改项

## Git 文件夹与 Agency Agents

1. 在「安装技能 → Git」中粘贴仓库地址。例如 `https://github.com/jnMetaCode/agency-agents-zh`。
2. 多技能仓库默认选「作为 Git 文件夹导入」。可以勾选部分内容，也可以切回原有的独立导入。
3. 在技能库点文件夹进入下一级，点面包屑返回。搜索覆盖当前目录及后代。菜单支持本机别名、加入当前预设和删除。存在筛选时，批量操作只针对匹配的条目。
4. 选择目标工具，点「全部启用」并确认后，才会部署该文件夹下尚未部署的技能。「撤销启用」只撤销同一台设备、同一路径和工具下由该批操作添加且记录仍匹配的部署。单独启用的技能需要单独关闭。
5. 在文件夹内打开某个技能的「… → 复制为独立 Skill」，会在根目录创建带 `-copy` 后缀的独立副本。副本不继承上游更新、部署和预设关系。
6. 点仓库卡片的刷新按钮查看差异。确认后会应用新增和修改，包括之前未选择的上游条目。冲突和上游已删除的条目留在本地。文件夹通过该按钮更新。

Agency 角色会转换为标准 `SKILL.md`。默认只入库，不部署。导入时可单独选择是否允许 Codex 自动匹配。默认关闭，部署后可以在 Codex 中用 `$economy-designer` 等技能名点名调用。已部署技能的名称和描述仍可能出现在 Codex 的上下文中。

数据库升级到 v10，增加仓库导入哈希表。原有单项技能及其部署路径不变。旧版软件会拒绝打开新版数据库。

## Git folders and Agency Agents

Choose a Git folder or individual skills in the Git import preview. Browse without deploying. Enable a folder recursively for a tool, then undo the same batch to keep prior deployments. Copy a member to create an independent root skill. Use the folder refresh button to review upstream changes. Local conflicts and upstream removals are retained. Generated Agency skills require explicit invocation by default. This version uses database schema 10.

## Windows x64 本地打包

在 Windows x64 上安装项目依赖后，运行 `npm run tauri:build:windows`。安装包生成在 `src-tauri/target/release/bundle/nsis/`。此命令跳过更新器签名产物，保留默认发布流程的配置。

## [1.46.3] - 2026-12-13

### 用户可见更新

- 修复文件变动导致启动更新检查反复执行、通知堆积的问题。定时更新仍按设置运行。
- 确认上游已删除某个 Git 技能后，保留本地副本并停止后台重试。手动更新可重新查找已移动或恢复的技能。
- 修复重新索引或恢复备份后丢失安装时指定名称的问题。
- 修复技能卡片中操作按钮的无障碍访问问题，支持通过拖拽手柄使用键盘排序。

### User-facing

- Run the startup skill update check once per launch and prevent duplicate notifications. Scheduled checks still follow your settings.
- Keep local copies when a Git skill disappears upstream. Background checks skip it until you retry manually.
- Preserve names chosen during installation across reindexing and backup restores.
- Keep card actions accessible and support keyboard sorting from the drag handle.

## [1.46.2] - 2026-12-13

### 用户可见更新

- 全局工作区直接点击多个 Preset，再次点击取消。移除叠加、独占和相关设置，保留常驻星标。
- 取消预设时保留常驻技能和其他已选预设仍在使用的技能。左侧仍用于浏览和编辑。
- 旧版独占记录在启动时自动解除。保留已部署技能和常驻配置，原独占预设不再被锁定。

### User-facing

- Select multiple presets directly in a global workspace. Click again to deselect. Pinned skills and skills required by another selected preset stay enabled.
- Retire the old mode controls and release exclusive preset locks while keeping current deployments and pins.

## [1.46.1] - 2026-12-13

### 用户可见更新

- 左侧 Preset 仅浏览和编辑。前往「全局工作区 → Codex」等具体工作区，在顶部选择叠加或独占。叠加时点击已勾选的预设可停用，独占时点击当前预设可重新应用。
- 点击星标管理常驻。全部 Agents 页的批量操作跳过独占中的 Agent。删除被拦截时，确认框会显示原因及占用预设的 Agent。

### User-facing

- The sidebar now opens presets for editing. Choose stack or exclusive mode in each agent workspace. Click an applied exclusive preset to reapply it.
- Pin skills in the workspace. Overview actions skip exclusive agents. Blocked deletion shows which agents still use the preset.

## [1.46.0] - 2026-12-13

### 用户可见更新

- 在左侧选择全局 Agent，点击独占，确认预设和常驻技能。首次切换可把原部署保存为备份预设。叠加模式仍是默认值。
- 独占模式下点击其他预设切换，右键仅浏览。在技能库点击星标设置常驻，或选择多个技能、整个 Git 文件夹。编辑预设后需重新应用。
- “实际启用”只统计该 Agent 的受管全局部署。独占时临时添加的技能在下次切换时关闭。仅保留常驻、退出独占和撤销切换都可在技能库操作。
- 首次启动升级到数据库 v11。请提前退出程序并备份。部署策略保存在本机。外部、系统、插件和项目技能不由独占模式移除。

### User-facing

- Choose an agent and preview an exclusive preset. Stack mode remains the default. Right-click to browse without switching. Use stars to pin skills or pin the contents of a Git folder.
- Reapply after edits, switch to pins only, undo the last switch or exit exclusive mode. Temporary skills expire on the next switch. Only managed global deployments are in scope.
- Back up before the schema 11 upgrade. Deployment policies stay on this machine.

## [1.45.1] - 2026-12-13

### 用户可见更新

- 新增 Git 仓库分级管理和 Agency Agents 导入，支持按文件夹批量启用、撤销和复制为独立 Skill。
- 升级前请退出托盘程序，备份技能库和配置。首次启动会升级数据库，回退到 1.45.0 需恢复旧库。

### User-facing

- Import Agency Agents into Git folders, enable or undo a batch, and copy individual skills to the library root.
- Quit the tray app and back up your library and settings before upgrading. Rolling back to 1.45.0 requires the pre-upgrade database.

## [1.45.0] - 2026-12-01

### 用户可见更新

- **技能重命名**。在技能库的卡片、列表或详情页打开「…」→「重命名」，输入别名并保存。例如，可以把 `diagnosing-bugs` 显示为「排查故障」，用中文别名或原名都能搜索到它。
- 别名保存在本机，重启后仍然有效。Agent 继续使用技能原名。清空别名并保存即可恢复默认显示名。

### User-facing

- **Rename a skill locally.** Open **… → Rename** on a library card, list row, or detail page. Search by either the alias or the original name.
- Aliases persist on this device across restarts. Agents keep using the original skill name. Clear the alias and save to restore the default title.
