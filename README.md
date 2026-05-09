# For My Darling

给赵若昕的个人主页。  
这不是一个只为了展示页面而存在的项目，而是一块留在互联网上的永久领地：用文章、照片、留言和时间，把关于她的温柔认真地保存下来。

线上地址：[zhaoruoxin.cn](https://zhaoruoxin.cn)

## 项目简介

本项目基于 Node.js、Express、EJS 和 SQLite 构建，前端样式来自 HTML5 UP Massively 模板并进行了个人主页与内容管理方向的改造。网站支持文章展示、分类浏览、用户注册登录、个人资料、关注关系、评论互动、投稿审核、后台管理、邮件通知、分享二维码与分享海报等功能。

它既是一个个人主页，也是一套轻量内容管理系统，适合用来长期维护一位重要的人、一段关系，或一份私人而公开的纪念。

## 功能特性

- 文章首页与文章详情页
- 分类管理与文章优先级展示
- 用户注册、登录、找回密码、修改密码
- 用户主页、头像、签名、性别等资料维护
- 关注、粉丝、互相关注关系
- 评论、回复、博主回复提醒
- 普通用户投稿与后台审核
- 管理员后台：文章、分类、用户、评论、站点设置管理
- 邮件验证码与投稿/审核/评论通知
- 文章分享二维码与分享海报生成
- `robots.txt` 与 `sitemap.xml`，便于搜索引擎收录
- SQLite 本地数据库，部署和备份都比较轻量

## 技术栈

- Runtime: Node.js
- Web Framework: Express
- Template Engine: EJS
- Database: SQLite
- Upload: Multer
- Image Processing: Sharp
- Mail: Nodemailer
- Password Hash: bcryptjs
- QR Code: qrcode
- Sitemap: sitemap

## 目录结构

```text
.
├── public/              # 静态资源、图片、前端脚本和样式
│   ├── assets/          # HTML5 UP 模板资源
│   ├── images/          # 站点固定图片资源
│   └── uploads/         # 用户上传资源，默认不提交到 git
├── share_cache/         # 分享二维码/海报缓存，默认不提交到 git
├── views/               # EJS 页面模板
├── logo/                # Logo 与 favicon 原始资源
├── server.js            # Express 服务主文件
├── package.json         # 项目依赖与启动脚本
├── .env.example         # 环境变量示例
└── README.md
```

## 本地运行

1. 安装依赖：

```bash
npm install
```

2. 创建本地敏感配置文件：

```bash
cp config/secrets.example.json config/secrets.json
```

Windows PowerShell 可使用：

```powershell
Copy-Item config/secrets.example.json config/secrets.json
```

3. 修改 `config/secrets.json` 中的管理员账号、密码、邮件服务和 session secret。

4. 启动项目：

```bash
npm start
```

默认访问地址：

```text
http://localhost:3000
```

## 环境变量

后端会优先读取 `config/secrets.json`，如果该文件不存在，再读取 `.env` 或系统环境变量。`config/secrets.json` 已加入 `.gitignore`，用于保存本机或服务器上的真实敏感信息，不应提交到 GitHub。

| 变量名 | 说明 |
| --- | --- |
| `PORT` | 服务端口，默认 `3000` |
| `SESSION_SECRET` | Session 加密密钥，生产环境必须改成足够长的随机字符串 |
| `ADMIN_USER` | 管理员登录账号 |
| `ADMIN_PASS` | 管理员登录密码 |
| `SMTP_HOST` | SMTP 服务器地址 |
| `SMTP_PORT` | SMTP 端口 |
| `SMTP_SECURE` | 是否使用安全连接，通常 `true` |
| `SMTP_USER` | 发信邮箱账号 |
| `SMTP_PASS` | 发信邮箱授权码或密码 |
| `NOTIFY_EMAIL` | 博主接收通知的邮箱 |

## 数据与上传文件

项目使用 SQLite，本地数据库文件为 `cms.db`。数据库、上传文件、分享海报缓存都属于运行时数据，默认不会提交到 git：

- `cms.db`
- `cms*.db`
- `public/uploads/*`
- `share_cache/*`

如果需要迁移线上站点，请单独备份数据库和上传目录。

## 部署提示

生产环境建议：

- 使用进程管理工具运行 Node 服务，例如 PM2
- 将 `.env` 仅保存在服务器，不提交到 GitHub
- 定期备份 `cms.db` 和 `public/uploads`
- 配置 Nginx 反向代理与 HTTPS
- 定期更换管理员密码和 SMTP 授权码

PM2 示例：

```bash
pm2 start server.js --name zhaoruoxin
pm2 save
```

## GitHub 上传

仓库地址：

[https://github.com/PTYetro/For-my-Darling.git](https://github.com/PTYetro/For-my-Darling.git)

首次上传可执行：

```bash
git init
git add .
git commit -m "Initial commit"
git branch -M main
git remote add origin https://github.com/PTYetro/For-my-Darling.git
git push -u origin main
```

如果远程仓库已有内容，先执行：

```bash
git pull origin main --rebase
git push -u origin main
```

## 关于这个项目

有些网站是为了业务，有些网站是为了流量。这个项目更像是为一个人点亮的一盏灯。

愿它长久地留在互联网上。  
愿每一次打开，都能让她知道：她被认真地喜欢着，也被认真地记录着。
