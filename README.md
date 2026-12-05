# Aether Blog

个人博客，记录 AI 时代的工作方式与长期思考。

- 线上地址：<https://aether.spring-smart.com>
- 框架：[Hexo](https://hexo.io/) 8.x
- 主题：[hexo-theme-aether](https://www.npmjs.com/package/hexo-theme-aether)
- 部署：Cloudflare Pages

## 环境要求

- Node.js >= 20.19.0（推荐使用 `.nvmrc` 指定的 22.23.4，`nvm use` 即可）

## 快速开始

```bash
# 安装依赖
npm install

# 本地预览（默认 http://localhost:4000）
npm run dev

# 构建静态文件（输出到 public/）
npm run build

# 清理缓存与生成产物
npm run clean
```

## 写作

```bash
# 新建文章（模板见 scaffolds/post.md）
npx hexo new post "文章标题"
```

文章位于 `source/_posts/`，文件名格式为 `日期-标题.md`。配置了 `future: true`，因此带有未来日期的文章也会正常构建，可用于系列文章的定时发布计划。

## 目录结构

```
├── _config.yml            # Hexo 站点配置
├── _config.aether.yml     # 主题配置（与主题源码分离的覆盖配置）
├── scaffolds/             # 文章模板
├── scripts/               # Hexo 脚本（构建时自动加载）
│   ├── inject-gtm.js              # 注入 Google Tag Manager
│   ├── inject-gsc-verification.js # 注入 Search Console 验证 meta
│   ├── inject-header-css.js       # 注入自定义头部样式
│   └── inject-photoswipe.js       # 注入 PhotoSwipe 图片灯箱
├── source/
│   ├── _posts/            # 文章
│   ├── about/             # 关于页
│   ├── categories/        # 分类页
│   ├── tags/              # 标签页
│   └── css/               # 自定义样式
└── package.json
```

`scripts/` 下的注入脚本基于 `hexo.extend.injector` 实现，在不修改主题源码的前提下向页面 `<head>` 注入第三方代码。

## 站点功能

- **评论**：[Waline](https://waline.js.org/)（自建服务 `waline.spring-smart.com`，前端资源走自有 CDN）
- **统计**：Cloudflare Web Analytics + Google Tag Manager
- **订阅**：RSS（Atom，路径 `/atom.xml`）
- **SEO**：sitemap.xml、Search Console 验证
- **图片浏览**：PhotoSwipe 灯箱
- **其他**：深色模式、pangu 中英文混排空格、命令面板（cmdk）

## 部署

静态站点托管在 Cloudflare Pages，推送到 `main` 分支后自动构建部署。
