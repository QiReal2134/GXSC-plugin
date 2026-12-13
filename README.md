# GXSC-plugin for Cardien

GXSC-plugin 是可选的本地源码扩展，提供游戏、小工具、公共聊天室、签到、等级称号、邀请码、投票和个性化推荐。它不能单独启动；Cardien 论坛、博客、评论、私信与审核不依赖本扩展。

## 安装

将本仓库与 [Cardien](https://github.com/QiReal2134/Cardien) 并排检出。v1.0.0 适配 Cardien v2.19.0。在 Cardien 目录执行：

```bash
npm run gxsc:install -- ../GXSC-plugin
npm run gxsc:status
npm ci
npm run build
```

部署同一目录的后端和 `web/dist`，重启 Cardien API。具备站点配置权限的管理员可在「GXSC 扩展」逐项启用或暂停模块。生产使用与两个版本匹配的预编译组合包。后台「系统更新」可单独检查和更新 GXSC-plugin。

## 停用与卸载

只暂停某个功能用后台开关。物理卸载请从已安装扩展的独立核心目录执行 `npm run gxsc:uninstall`，重新构建、部署并重启。卸载不清理既有配置、邀请码用量、经验、投票或其他历史数据；重装后按原开关恢复。

若注册强制邀请码，建议先关闭这一设置；否则卸载后新注册会继续受阻，须在站点配置中显式解除。生产迁移前备份数据库；测试用临时 PGlite，不要向生产库写入 seed 或测试数据。
