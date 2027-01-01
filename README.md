# GXSC-plugin for Cardien

GXSC-plugin 是可选的本地源码扩展，提供小工具、公共聊天室、签到、等级称号、邀请码、投票和个性化推荐。游戏和联机由独立的 Game-plugin 提供。GXSC 不能单独启动；Cardien 论坛、博客、评论、私信与审核不依赖本扩展。

## 安装

将本仓库 v1.5.2 与 [Cardien v2.27.0](https://github.com/QiReal2134/Cardien/releases/tag/v2.27.0) 并排检出。CI 通过 CARDIEN_CORE_REF 指定对应的核心提交，默认跟随 main。请在 Cardien 目录运行以下命令。

```bash
npm run gxsc:install -- ../GXSC-plugin
npm run gxsc:status
npm ci
npm run check
```

部署同一目录的后端和 `web/dist`，重启 Cardien API。具备站点配置权限的管理员可在「GXSC 扩展」逐项启用或暂停模块。使用预编译组合包时，请核对核心与所有已安装插件的版本，并校验同名 `.sha256`。

开启「邀请码」后，登录用户可在「我的」或 `/invites` 生成邀请链接与二维码、查看剩余名额或作废邀请码。注册页会预先检查邀请码是否可用，成功注册时才扣减名额。「注册需邀请码」由站点配置单独控制。

从 v1.3.x 升级请先备份数据库和配置，在新目录检出配套核心与插件并一起部署。若需保留游戏，请同时检出 [Game-plugin v1.0.2](https://github.com/QiReal2134/Game-plugin/releases/tag/v1.0.2)，在构建前运行 `npm run game:install -- ../Game-plugin`。首次拆分后请部署匹配的源码和前端。此后在 Cardien v2.26.0 及以上版本，可通过后台「系统更新」逐项更新已有匹配组合包和校验文件的插件。

## 停用与卸载

只暂停某个功能用后台开关。物理卸载请从已安装扩展的独立核心目录执行 `npm run gxsc:uninstall`，重新构建、部署并重启。卸载不清理既有配置、邀请码用量、经验、投票或其他历史数据；重装后按原开关恢复。

若注册强制邀请码，建议先关闭这一设置；否则卸载后新注册会继续受阻，须在站点配置中显式解除。生产迁移前备份数据库；测试用临时 PGlite，不要向生产库写入 seed 或测试数据。

## 圣诞树留言箱（1.3.0）

需要配套的 Cardien 核心（含 0020_christmas、0021_tree_guests 迁移和图片打包规则）。部署前在目标数据库执行 npm run db:migrate-runtime，重新构建前端、重启服务，在 GXSC 扩展中开启「小工具」。入口 /toys/christmas。

每个账号每年可创建一棵树。分享链接仅限站内登录用户查看和留言。每位好友每棵树限一条，解锁前可撤回。每年北京时间 12 月 24 日 20:00 起仅树主能通过接口读取正文；数据库存储明文。次年归档，往年树不可新增留言。

树主可保存树色、树顶装饰、星光与飘雪。仅使用站内账号，不需要微信授权。
