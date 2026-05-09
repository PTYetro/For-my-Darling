require('dotenv').config();
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const bodyParser = require('body-parser');
const session = require('express-session');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const nodemailer = require('nodemailer');
const moment = require('moment');
const QRCode = require('qrcode');
// [新增] 引入 bcryptjs 用于密码加密
const bcrypt = require('bcryptjs');

const localSecretsPath = path.join(__dirname, 'config', 'secrets.json');
const localSecrets = fs.existsSync(localSecretsPath)
  ? JSON.parse(fs.readFileSync(localSecretsPath, 'utf8'))
  : {};

function getSecret(key, fallback = '') {
  if (Object.prototype.hasOwnProperty.call(localSecrets, key)) return localSecrets[key];
  if (Object.prototype.hasOwnProperty.call(process.env, key)) return process.env[key];
  return fallback;
}

const app = express();
app.set('trust proxy', 1);
const db = new sqlite3.Database('./cms.db');
const PORT = getSecret('PORT', 3000);
const SESSION_SECRET = getSecret('SESSION_SECRET', 'change-this-session-secret');

// --- 🔒 管理员安全配置 (硬编码部分) ---
const ADMIN_USER = getSecret('ADMIN_USER', 'admin');
const ADMIN_PASS = getSecret('ADMIN_PASS', 'change-me');

// --- 📧 邮件服务配置 ---
const transporter = nodemailer.createTransport({
    host: getSecret('SMTP_HOST', "smtp.exmail.qq.com"),
    port: Number(getSecret('SMTP_PORT', 465)),
    secure: String(getSecret('SMTP_SECURE', true)) !== 'false',
    auth: {
        user: getSecret('SMTP_USER'), 
        pass: getSecret('SMTP_PASS')        
    }
});

const NOTIFY_EMAIL = getSecret('NOTIFY_EMAIL'); // 博主接收通知的邮箱

const BLOGGER_ID = 0;
const BLOGGER_NAME = "赵若昕(博主)";

function isBlogger(req) {
  return !!req.session.isAdmin || (req.session.user && (req.session.user.id === BLOGGER_ID || req.session.user.isBlogger));
}

function setBloggerSession(req, cb) {
    req.session.isAdmin = true;
  
    // 先给一个兜底默认值
    req.session.user = {
      id: BLOGGER_ID,
      nickname: BLOGGER_NAME,
      email: NOTIFY_EMAIL,
      gender: "保密",
      avatar: "/images/default-avatar.png",
      signature: "",
      isBlogger: true
    };
  
    // 再从 settings 读取真实的博主头像/签名（如果有）
    db.all(
      "SELECT key, value FROM settings WHERE key IN ('blogger_avatar','blogger_signature','blogger_nickname')",
      (err, rows) => {
        if (!err && rows && rows.length) {
          const map = {};
          rows.forEach(r => map[r.key] = r.value);
  
          if (map.blogger_avatar) req.session.user.avatar = map.blogger_avatar;
          if (typeof map.blogger_signature === 'string') req.session.user.signature = map.blogger_signature;
          if (typeof map.blogger_nickname === 'string' && map.blogger_nickname.trim()) {
            req.session.user.nickname = map.blogger_nickname.trim();
          }
          
        }
        if (typeof cb === 'function') cb();
      }
    );
  }
  


// --- 配置上传 ---
const uploadDir = path.join(__dirname, 'public/uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
// --- 🔗 分享素材缓存目录（不要放 public 下，避免静态资源绕过鉴权） ---
const shareDir = path.join(__dirname, 'share_cache');
if (!fs.existsSync(shareDir)) fs.mkdirSync(shareDir, { recursive: true });
// --- 分享海报输出规格（为低带宽优化）---
const SHARE_POSTER_W = 720;
const SHARE_POSTER_H = 1120;
const SHARE_COVER_H  = 420;
const SHARE_QR_SIZE  = 260;
const SHARE_JPEG_QUALITY = 72; // 70~82 都行：数字越小体积越小


const storage = multer.memoryStorage();
const upload = multer({ storage: storage });

app.set('view engine', 'ejs');
app.use(express.static('public')); 
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(session({ 
    secret: SESSION_SECRET, 
    resave: false, 
    saveUninitialized: true,
    cookie: { maxAge: 24 * 60 * 60 * 1000 } // Session 有效期 24 小时
}));

// --- 初始化数据库 & 自动迁移 ---
db.serialize(() => {
    // 1. 基础文章表
    // 1. 基础文章表
db.run(`CREATE TABLE IF NOT EXISTS articles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    date TEXT,
    created_at TEXT,
    content TEXT,
    image TEXT,
    priority INTEGER DEFAULT 0,
    category TEXT
)`);

// ✅ 迁移：必须先 PRAGMA 拿到 cols，再判断要不要 ALTER
db.all("PRAGMA table_info(articles)", (err, columns) => {
    const cols = (columns || []).map(c => c.name);

    // 1) created_at（投稿时间：含时分秒）
    if (!cols.includes('created_at')) {
        db.run("ALTER TABLE articles ADD COLUMN created_at TEXT DEFAULT ''");
    }

    // 2) 你之前已有的字段迁移
    if (!cols.includes('author_id')) db.run("ALTER TABLE articles ADD COLUMN author_id INTEGER DEFAULT 0");
    if (!cols.includes('status')) db.run("ALTER TABLE articles ADD COLUMN status INTEGER DEFAULT 1");
    if (!cols.includes('reject_reason')) db.run("ALTER TABLE articles ADD COLUMN reject_reason TEXT DEFAULT ''");
    if (!cols.includes('reviewed_at')) db.run("ALTER TABLE articles ADD COLUMN reviewed_at TEXT DEFAULT ''");
    if (!cols.includes('reviewed_by')) db.run("ALTER TABLE articles ADD COLUMN reviewed_by INTEGER DEFAULT 0");

    // 3) ✅ 回填历史 created_at（老数据无法恢复真实时分秒，用 00:00:00 兜底）
    db.run(`
        UPDATE articles
        SET created_at =
          CASE
            WHEN created_at IS NULL OR TRIM(created_at) = '' THEN
              CASE
                WHEN date IS NOT NULL AND LENGTH(date)=10 THEN date || ' 00:00:00'
                ELSE COALESCE(date,'')
              END
            ELSE created_at
          END
    `);
});


    // 2. 设置表
    db.run("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)");
    db.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('site_title', '赵若昕个人主页')");
    db.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('intro_text', '这里是我的个人作品集与生活记录')");
    db.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('blogger_avatar', '/images/default-avatar.png')");
    db.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('blogger_signature', '')");
    db.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('blogger_nickname', ?)", [BLOGGER_NAME]);


    // 3. 分类表
    db.run(`CREATE TABLE IF NOT EXISTS categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, value TEXT, priority INTEGER DEFAULT 0
    )`);
    
    // [升级] 检查 categories 表新字段
    db.all("PRAGMA table_info(categories)", (err, columns) => {
        const cols = columns.map(c => c.name);
        if (!cols.includes('allow_submit')) db.run("ALTER TABLE categories ADD COLUMN allow_submit INTEGER DEFAULT 0"); // 1=允许用户投稿
    });
    
    // 4. 用户表
    db.run(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE,
        password TEXT,
        nickname TEXT,
        gender TEXT,
        status INTEGER DEFAULT 1,
        created_at TEXT
    )`);

    // [升级] 检查 users 表新字段 (头像、签名)
    db.all("PRAGMA table_info(users)", (err, columns) => {
        const cols = columns.map(c => c.name);
        if (!cols.includes('avatar')) db.run("ALTER TABLE users ADD COLUMN avatar TEXT DEFAULT '/images/default-avatar.png'"); // 默认头像
        if (!cols.includes('signature')) db.run("ALTER TABLE users ADD COLUMN signature TEXT DEFAULT '这个人很懒，什么都没写'");
    });

    // 5. 验证码表
    db.run(`CREATE TABLE IF NOT EXISTS verification_codes (
        email TEXT,
        code TEXT,
        expires_at INTEGER
    )`);

    // 5.1 密码验证码表（找回密码 / 修改密码）
    db.run(`CREATE TABLE IF NOT EXISTS password_codes (
        email TEXT NOT NULL,
        purpose TEXT NOT NULL,
        code TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(email, purpose)
    )`);


    // 6. 评论/留言表
    db.run(`CREATE TABLE IF NOT EXISTS comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT, 
        article_id INTEGER, 
        name TEXT, 
        content TEXT, 
        date TEXT, 
        email TEXT, 
        parent_id INTEGER DEFAULT 0,
        is_admin INTEGER DEFAULT 0,
        user_id INTEGER DEFAULT 0 
    )`);
    // 7. 关注关系表（follows）
    db.run(`
        CREATE TABLE IF NOT EXISTS follows (
          follower_id INTEGER NOT NULL,
          followee_id INTEGER NOT NULL,
          created_at TEXT DEFAULT (datetime('now','localtime')),
          PRIMARY KEY (follower_id, followee_id)
        )
      `);
      db.run("CREATE INDEX IF NOT EXISTS idx_follows_follower ON follows(follower_id)");
      db.run("CREATE INDEX IF NOT EXISTS idx_follows_followee ON follows(followee_id)");
    // [升级] 检查 comments 表新字段 (is_deleted)
    db.all("PRAGMA table_info(comments)", (err, columns) => {
        const cols = columns.map(c => c.name);
        if (!cols.includes('user_id')) db.run("ALTER TABLE comments ADD COLUMN user_id INTEGER DEFAULT 0");
        if (!cols.includes('parent_id')) db.run("ALTER TABLE comments ADD COLUMN parent_id INTEGER DEFAULT 0");
        if (!cols.includes('is_admin')) db.run("ALTER TABLE comments ADD COLUMN is_admin INTEGER DEFAULT 0");
        // [新增] 软删除标记
        if (!cols.includes('is_deleted')) db.run("ALTER TABLE comments ADD COLUMN is_deleted INTEGER DEFAULT 0"); // 1=已删除
    });

    // [新增] 数据自动修复：关联旧评论到用户
    // 逻辑：如果评论表里的 email 和用户表里的 email 相同，但评论的 user_id 是 0，则把用户的 ID 更新过去。
    const fixSql = `
        UPDATE comments 
        SET user_id = (SELECT id FROM users WHERE users.email = comments.email)
        WHERE (user_id = 0 OR user_id IS NULL) 
        AND email IN (SELECT email FROM users)
    `;
    
    db.run(fixSql, (err) => {
        if (!err && this.changes > 0) {
            console.log(`[系统维护] 已自动关联修复了 ${this.changes} 条历史评论到对应用户。`);
        }
    });
});

// --- 工具函数 ---
// --- 工具函数 ---
function stripHtml(html) {
    if (!html) return "";
    
    // 1. 先把换行标签变成空格，防止文字粘连
    let text = html.replace(/<br\s*\/?>/gim, ' ').replace(/<\/p>/gim, ' ').replace(/<\/div>/gim, ' ');
    
    // 2. 去掉所有 HTML 标签 (<p>, <div>, <script> 等)
    text = text.replace(/<[^>]+>/g, '');
    
    // 3. [新增] 手动替换常见的 HTML 实体字符
    text = text.replace(/&nbsp;/gi, ' ')      // 替换空格
               .replace(/&ldquo;/gi, '“')     // 替换左双引号
               .replace(/&rdquo;/gi, '”')     // 替换右双引号
               .replace(/&lsquo;/gi, '‘')     // 替换左单引号
               .replace(/&rsquo;/gi, '’')     // 替换右单引号
               .replace(/&hellip;/gi, '...')  // 替换省略号
               .replace(/&mdash;/gi, '—')     // 替换破折号
               .replace(/&quot;/gi, '"')      // 替换引号
               .replace(/&apos;/gi, "'")      // 替换撇号
               .replace(/&lt;/gi, '<')        // 替换小于号
               .replace(/&gt;/gi, '>')        // 替换大于号
               .replace(/&amp;/gi, '&');      // 替换 & 符号 (必须放最后)

    // 4. 去掉多余的连续空格，并截取前 150 个字
    text = text.replace(/\s+/g, ' ').trim();
    return text.substring(0, 150) + '...';
}

// ===== 关注功能：通用工具 =====
function requireLogin(req, res, next) {
    if (!req.session.user && !isBlogger(req)) return res.redirect('/login-user');
    next();
  }
  
  function getBloggerPublicInfo(cb) {
    db.all("SELECT key, value FROM settings WHERE key IN ('blogger_avatar','blogger_signature','blogger_nickname')", (err, rows) => {
        const map = {};
        (rows || []).forEach(r => map[r.key] = r.value);
      
        const nick = (map.blogger_nickname && String(map.blogger_nickname).trim())
          ? String(map.blogger_nickname).trim()
          : BLOGGER_NAME;
      
        cb({
          id: BLOGGER_ID,
          nickname: nick,
          avatar: map.blogger_avatar || '/images/default-avatar.png',
          signature: map.blogger_signature || ''
        });
      });
      
  }
  
  function getUserPublicInfoById(userId, cb) {
    if (userId === BLOGGER_ID) {
      return getBloggerPublicInfo(cb);
    }
    db.get("SELECT id, nickname, avatar, signature, status FROM users WHERE id = ?", [userId], (err, u) => {
      if (err || !u || u.status !== 1) return cb(null);
      cb(u);
    });
  }
  
  function countFollowers(userId, cb) {
    db.get("SELECT COUNT(*) AS c FROM follows WHERE followee_id = ?", [userId], (err, row) => cb((row && row.c) || 0));
  }
  function countFollowing(userId, cb) {
    db.get("SELECT COUNT(*) AS c FROM follows WHERE follower_id = ?", [userId], (err, row) => cb((row && row.c) || 0));
  }
  
  function checkFollow(a, b, cb) {
    // a 是否关注 b
    db.get("SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?", [a, b], (err, row) => cb(!!row));
  }
  

// --- [核心] 图片压缩与保存函数 ---
async function saveCompressedImage(fileBuffer, originalName) {
    const timestamp = Date.now();
    const random = Math.round(Math.random() * 1E9);
    // 强制转为 jpeg 格式以获得更好的压缩率，或者保留原格式
    // 这里我们生成一个新的文件名
    const filename = `${timestamp}-${random}.jpeg`; 
    const filepath = path.join(uploadDir, filename);

    try {
        // 使用 sharp 进行压缩
        await sharp(fileBuffer)
            .resize({ 
                width: 1920, // 限制最大宽度为 1920px (防止超大图)
                withoutEnlargement: true // 如果图本来就很小，不要放大
            }) 
            .jpeg({ quality: 80, mozjpeg: true }) // 转换为 JPEG，质量 80% (肉眼几乎看不出区别，体积减小很多)
            .toFile(filepath);
            
        return 'uploads/' + filename;
    } catch (error) {
        console.error('图片压缩失败:', error);
        // 如果压缩失败，尝试原样保存（兜底方案）
        const fallbackName = `${timestamp}-${random}${path.extname(originalName)}`;
        fs.writeFileSync(path.join(uploadDir, fallbackName), fileBuffer);
        return 'uploads/' + fallbackName;
    }
}

function autoWrapVideo(content) {
    if (!content) return "";
    let text = content;
    const unwrapRegex = /<div class="video-container">\s*(<iframe[^>]*src="[^"]*player\.bilibili\.com[^>]*>.*?<\/iframe>)\s*<\/div>/gi;
    text = text.replace(unwrapRegex, '$1');
    const wrapRegex = /(<iframe[^>]*src="[^"]*player\.bilibili\.com[^>]*>.*?<\/iframe>)/gi;
    text = text.replace(wrapRegex, '<div class="video-container">$1</div>');
    return text;
}

// 邮件发送函数
function sendEmailNotification(to, subject, htmlContent) {
    if (!transporter.options.auth.user || !transporter.options.auth.pass) {
        console.log("邮件未发送：SMTP_USER 或 SMTP_PASS 未配置");
        return;
    }
    const mailOptions = {
        from: `"赵若昕主页Bot" <${transporter.options.auth.user}>`,
        to: to,
        subject: subject,
        html: htmlContent
    };
    transporter.sendMail(mailOptions, (error, info) => {
        if (error) console.log("邮件发送失败:", error);
        else console.log("邮件发送成功:", info.response);
    });
}

// ✅ 带附件/内嵌图的邮件发送（nodemailer attachments + cid）
function sendEmailNotificationRich(to, subject, htmlContent, attachments = []) {
  if (!transporter.options.auth.user || !transporter.options.auth.pass) {
    console.log("邮件未发送：SMTP_USER 或 SMTP_PASS 未配置");
    return;
  }
  const mailOptions = {
    from: `"赵若昕主页Bot" <${transporter.options.auth.user}>`,
    to,
    subject,
    html: htmlContent,
    attachments
  };
  transporter.sendMail(mailOptions, (error, info) => {
    if (error) console.log("邮件发送失败:", error);
    else console.log("邮件发送成功:", info.response);
  });
}


// 读取 settings 表为对象（避免每个页面重复写）
function getSettingsMap(cb) {
    db.all("SELECT * FROM settings", (err, rows) => {
        const settings = {};
        (rows || []).forEach(r => settings[r.key] = r.value);
        cb(settings);
    });
}

function getBloggerNickname(cb) {
    db.get("SELECT value FROM settings WHERE key='blogger_nickname'", (err, row) => {
      const nick = row && row.value && String(row.value).trim()
        ? String(row.value).trim()
        : BLOGGER_NAME;
      cb(nick);
    });
  }
  

// 渲染用户登录页（统一补齐 settings / msg）
function renderLoginUser(res, { error = null, msg = null } = {}) {
    getSettingsMap((settings) => {
        res.render('login-user', { error, msg, settings });
    });
}

// 渲染注册页（统一补齐 settings）
function renderRegister(res, { error = null } = {}) {
    getSettingsMap((settings) => {
        res.render('register', { settings, error });
    });
}

// ✅ 生成当前站点 BaseUrl（用于邮件里的链接）
// 例：http://localhost:3000 或 https://你的域名
function getBaseUrl(req) {
  // 1) 优先取反代头（配合 app.set('trust proxy', 1)）
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim();

  // 2) host 优先取 x-forwarded-host，其次 Host
  let host = (req.headers['x-forwarded-host'] || req.get('host') || '')
    .split(',')[0]
    .trim();

  // 3) 去掉默认端口：https:443 / http:80
  host = host.replace(/:443$/, '').replace(/:80$/, '');

  return `${proto}://${host}`;
}


// --- 🔗 分享链接 / 二维码海报 相关工具函数 ---
function buildPostUrl(req, articleId) {
    return `${getBaseUrl(req)}/post/${articleId}`;
}

function escapeXml(str = '') {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

// 简单中文标题分行：按字符数切分（避免太长挤在一行）
function wrapTitle(title = '', maxCharsPerLine = 16, maxLines = 3) {
    const chars = Array.from(String(title));
    const lines = [];
    for (let i = 0; i < chars.length; i += maxCharsPerLine) {
        lines.push(chars.slice(i, i + maxCharsPerLine).join(''));
        if (lines.length >= maxLines) break;
    }
    // 超出部分用省略号
    const used = lines.join('').length;
    if (used < chars.length && lines.length > 0) {
        lines[lines.length - 1] = lines[lines.length - 1].replace(/.{0,1}$/, '…');
    }
    return lines.length ? lines : [''];
}

async function ensureQrImage(articleId, url, forceRefresh = false) {
    const qrPath = path.join(shareDir, `qr-${articleId}.png`);
    if (!forceRefresh && fs.existsSync(qrPath)) return qrPath;

    const qrBuffer = await QRCode.toBuffer(url, {
        type: 'png',
        width: SHARE_QR_SIZE,
        margin: 1,
        errorCorrectionLevel: 'H'
    });

    fs.writeFileSync(qrPath, qrBuffer);
    return qrPath;
}

async function ensurePosterImage(article, url, forceRefresh = false) {
    const posterPath = path.join(shareDir, `poster-${article.id}.jpg`);
    if (!forceRefresh && fs.existsSync(posterPath)) return posterPath;

    const canvasW = SHARE_POSTER_W;   // 720
    const canvasH = SHARE_POSTER_H;   // 1120
    const coverH  = SHARE_COVER_H;    // 420
    const qrSize  = SHARE_QR_SIZE;    // 260

    // 1) 封面图路径（没有就用默认图）
    const rawCover = (article.image && String(article.image).trim())
        ? String(article.image).trim()
        : 'images/pic01.jpg';
    const relCover = rawCover.replace(/^\/+/, '');
    const coverPath = path.join(__dirname, 'public', relCover);
    const coverExists = fs.existsSync(coverPath);

    // 2) 生成二维码 buffer
    const qrBuffer = await QRCode.toBuffer(url, {
        type: 'png',
        width: qrSize,
        margin: 1,
        errorCorrectionLevel: 'H'
    });

    // 3) 处理封面（避免“裁切太狠”）
    let coverBuffer;
    if (coverExists) {
        // 根据图片比例决定用 cover 还是 contain（比例差异大就用 contain，避免把上半截裁掉）
        let useContain = false;
        try {
            const meta = await sharp(coverPath).metadata();
            if (meta && meta.width && meta.height) {
                const srcRatio = meta.width / meta.height;
                const tgtRatio = canvasW / coverH; // 720/420
                const diff = Math.abs(Math.log(srcRatio / tgtRatio));
                // diff 越大代表比例差异越大，cover 会裁得很狠
                if (diff > 0.25) useContain = true;
            }
        } catch (_) {}

        if (useContain) {
            coverBuffer = await sharp(coverPath)
                .resize(canvasW, coverH, {
                    fit: 'contain',
                    background: '#f2f2f2'
                })
                .toBuffer();
        } else {
            coverBuffer = await sharp(coverPath)
                .resize(canvasW, coverH, {
                    fit: 'cover',
                    position: 'attention' // 比 centre 更不容易把主体裁没
                })
                .toBuffer();
        }
    } else {
        coverBuffer = await sharp({
            create: { width: canvasW, height: coverH, channels: 4, background: '#f2f2f2' }
        }).png().toBuffer();
    }

    // 4) 计算布局（✅ 全部基于 720×1120 动态算，避免越界裁切）
    const PAD_Y   = 24;
    const TITLE_H = 220;
    const GAP     = 18;

    const titleTop  = coverH + PAD_Y;
    const qrTop     = titleTop + TITLE_H + GAP;
    const bottomTop = qrTop + qrSize + GAP;
    const bottomH   = Math.max(0, canvasH - bottomTop); // 正常应为 160 左右

    // 5) 标题 SVG
    const lines = wrapTitle(article.title || '', 18, 3);
    const titleSvg = Buffer.from(`
<svg width="${canvasW}" height="${TITLE_H}" xmlns="http://www.w3.org/2000/svg">
  <style>
    .t { font-family: "Noto Sans CJK SC","Noto Sans CJK","WenQuanYi Micro Hei","Source Han Sans SC","DejaVu Sans",sans-serif; font-size: 40px; font-weight: 700; fill: #111; }
    .s { font-family: "Noto Sans CJK SC","Noto Sans CJK","WenQuanYi Micro Hei","Source Han Sans SC","DejaVu Sans",sans-serif; font-size: 24px; fill: #666; }
  </style>
  ${lines.map((l, i) => `<text x="54" y="${70 + i * 56}" class="t">${escapeXml(l)}</text>`).join('')}
  <text x="54" y="${TITLE_H - 26}" class="s">扫码阅读全文</text>
</svg>`);

    // 6) 底部说明 SVG（高度随剩余空间走，保证不会被裁）
    const bottomSvg = Buffer.from(`
<svg width="${canvasW}" height="${bottomH}" xmlns="http://www.w3.org/2000/svg">
  <style>
    .b { font-family: "Noto Sans CJK SC","Noto Sans CJK","WenQuanYi Micro Hei","Source Han Sans SC","DejaVu Sans",sans-serif; font-size: 22px; fill: #666; }
    .h { font-family: "Noto Sans CJK SC","Noto Sans CJK","WenQuanYi Micro Hei","Source Han Sans SC","DejaVu Sans",sans-serif; font-size: 20px; fill: #999; }
  </style>
  <text x="54" y="52" class="b">长按识别二维码，打开文章链接</text>
  <text x="54" y="100" class="h">${escapeXml(url)}</text>
</svg>`);

    // 7) 合成
    const poster = sharp({
        create: { width: canvasW, height: canvasH, channels: 4, background: '#ffffff' }
    });

    const qrResized = await sharp(qrBuffer).resize(qrSize, qrSize).png().toBuffer();

    await poster
        .composite([
            { input: coverBuffer, top: 0, left: 0 },
            { input: titleSvg,  top: titleTop,  left: 0 },
            { input: qrResized, top: qrTop,     left: Math.floor((canvasW - qrSize) / 2) },
            ...(bottomH > 0 ? [{ input: bottomSvg, top: bottomTop, left: 0 }] : [])
        ])
        .jpeg({ quality: SHARE_JPEG_QUALITY, mozjpeg: true })
        .toFile(posterPath);

    return posterPath;
}

// =====================================================
// 🔗 分享接口（必须补齐）：/api/share/:id + /share/qr/... + /share/poster/...
// 放置位置：ensurePosterImage() 后、app.use(fetchCategories) 前
// =====================================================

// 返回：分享链接 + 二维码URL + 海报URL（给前端 post.ejs 用）
app.get('/api/share/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
        return res.status(400).json({ success: false, error: '非法文章ID' });
    }

    db.get("SELECT id, title, image, status FROM articles WHERE id = ?", [id], async (err, article) => {
        if (err) return res.status(500).json({ success: false, error: err.message });
        if (!article) return res.status(404).json({ success: false, error: '文章不存在' });

        // 保险：原则上只有已发布文章才会有详情页，这里再兜底一次
        if (typeof article.status !== 'undefined' && Number(article.status) !== 1) {
            return res.status(403).json({ success: false, error: '文章未发布，无法分享' });
        }

        try {
            const url = buildPostUrl(req, id);

            // 生成（或命中缓存）
            await ensureQrImage(id, url, false);
            await ensurePosterImage(article, url, false);

            res.json({
                success: true,
                url,
                qr: `/share/qr/${id}.png`,
                poster: `/share/poster/${id}.jpg`
            });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message });
        }
    });
});

// 二维码图片：/share/qr/10.png
app.get('/share/qr/:id.png', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).send('bad id');

    const forceRefresh = String(req.query.refresh || '') === '1';

    try {
        const url = buildPostUrl(req, id);
        const qrPath = await ensureQrImage(id, url, forceRefresh);

        // refresh 时不要缓存；平时可缓存
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', forceRefresh ? 'no-store' : 'public, max-age=31536000, immutable');
        return res.sendFile(qrPath);
    } catch (e) {
        return res.status(500).send('qr error: ' + e.message);
    }
});

// 海报图片：/share/poster/10.png
app.get('/share/poster/:id.jpg', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).send('bad id');

    const forceRefresh = String(req.query.refresh || '') === '1';

    db.get("SELECT id, title, image, status FROM articles WHERE id = ?", [id], async (err, article) => {
        if (err) return res.status(500).send(err.message);
        if (!article) return res.status(404).send('not found');
        if (typeof article.status !== 'undefined' && Number(article.status) !== 1) return res.status(403).send('not published');

        try {
            const url = buildPostUrl(req, id);
            const posterPath = await ensurePosterImage(article, url, forceRefresh);

            res.setHeader('Content-Type', 'image/jpeg');
            res.setHeader('Cache-Control', forceRefresh ? 'no-store' : 'public, max-age=31536000, immutable');
            return res.sendFile(posterPath);
        } catch (e) {
            return res.status(500).send('poster error: ' + e.message);
        }
    });
});

app.get('/share/poster/:id.png', (req, res) => {
    const id = req.params.id;
    const q = req.originalUrl.includes('?') ? ('?' + req.originalUrl.split('?')[1]) : '';
    return res.redirect(302, `/share/poster/${id}.jpg${q}`);
});



// 中间件
const fetchCategories = (req, res, next) => {
    db.all("SELECT * FROM categories ORDER BY priority DESC", (err, categories) => {
        res.locals.categories = categories || [];
        next();
    });
};
app.use(fetchCategories);

// --- 🔐 认证路由 (新功能核心) ---

// 1. 发送验证码 API
app.post('/api/send-code', (req, res) => {
    const email = req.body.email;
    if (!email) return res.json({ success: false, error: '请输入邮箱' });

    // 检查邮箱是否已被注册
    db.get("SELECT id FROM users WHERE email = ?", [email], (err, user) => {
        if (user) return res.json({ success: false, error: '该邮箱已注册，请直接登录' });

        // 生成6位随机验证码
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = Date.now() + 5 * 60 * 1000; // 5分钟有效

        // 存入数据库 (先删除旧的，再插新的)
        db.run("DELETE FROM verification_codes WHERE email = ?", [email], () => {
            db.run("INSERT INTO verification_codes (email, code, expires_at) VALUES (?, ?, ?)", [email, code, expiresAt], () => {
                // 发送邮件
                sendEmailNotification(email, `[赵若昕主页] 您的注册验证码`, 
                    `<h3>欢迎注册！</h3><p>您的验证码是：<strong style="font-size:1.5rem; color:#18bfef;">${code}</strong></p><p>有效期5分钟，请勿泄露给他人。</p>`);
                res.json({ success: true });
            });
        });
    });
});

// 2. 用户注册接口
// [修改] 用户注册接口 (增加昵称查重逻辑)
app.post('/register', async (req, res) => {
    const { email, code, nickname, gender, password } = req.body;
    
    // 1. 校验验证码
    db.get("SELECT * FROM verification_codes WHERE email = ?", [email], async (err, record) => {
        if (!record || record.code !== code) return res.json({ success: false, error: '验证码错误' });
        if (Date.now() > record.expires_at) return res.json({ success: false, error: '验证码已过期，请重试' });

        // 2. [新增] 校验昵称是否已存在
        db.get("SELECT id FROM users WHERE nickname = ?", [nickname], async (err, existingUser) => {
            if (existingUser) {
                return res.json({ success: false, error: '昵称已存在，请换一个昵称' });
            }

            // 3. 昵称可用，继续注册流程
            const hashedPassword = await bcrypt.hash(password, 10);
            const createdAt = moment().format('YYYY-MM-DD HH:mm:ss');

            db.run("INSERT INTO users (email, password, nickname, gender, created_at) VALUES (?, ?, ?, ?, ?)",
                [email, hashedPassword, nickname, gender, createdAt], 
                function(err) {
                    if (err) return res.json({ success: false, error: '注册失败，可能邮箱已存在' });
                    
                    // 注册成功后，清理验证码
                    db.run("DELETE FROM verification_codes WHERE email = ?", [email]);
                    res.json({ success: true });
                }
            );
        });
    });
});

// 3. 用户登录页面 (GET)
app.get('/login-user', (req, res) => {
    return renderLoginUser(res, { error: null, msg: null });
  });
  

// 4. 用户登录接口 (POST)
app.post('/login-user', (req, res) => {
    const { email, password } = req.body;
    // ✅ 允许博主用“后台口令”直接前台登录（两种输入都兼容）
    if ((email === NOTIFY_EMAIL || email === ADMIN_USER) && password === ADMIN_PASS) {
        return setBloggerSession(req, () => res.redirect('/'));    // 登录成功回首页
    }
  
    db.get("SELECT * FROM users WHERE email = ?", [email], async (err, user) => {
        if (!user) return renderLoginUser(res, { error: '用户不存在' });
        
        // 检查封号状态
        if (user.status === 0) return renderLoginUser(res, { error: '您的账号已被封禁，无法登录。' });

        // 验证密码
        const match = await bcrypt.compare(password, user.password);
        if (match) {
            // 登录成功，写入 Session
            req.session.user = {
                id: user.id,
                nickname: user.nickname,
                email: user.email,
                gender: user.gender,
                avatar: user.avatar || '/images/default-avatar.png',
                signature: user.signature || ''
              };
              
              // ✅ 关联修复：把“旧版匿名评论”（user_id=0）按邮箱绑定到当前账号
              // 这样改头像/昵称后，历史评论也能跟随显示最新头像/昵称
              db.run(
                "UPDATE comments SET user_id = ? WHERE (user_id = 0 OR user_id IS NULL) AND email = ?",
                [user.id, user.email],
                () => {}
              );
              
              res.redirect('/');
              
        } else {
            return renderLoginUser(res, { error: '密码错误' });
        }
    });
});

// 5. 注册页面
app.get('/register', (req, res) => {
    return renderRegister(res);
  });

// 6. 用户注销
app.get('/logout-user', (req, res) => {
    req.session.user = null;
    req.session.isAdmin = false;  //  同步退出后台身份
    res.redirect('/');
  });

app.post('/api/send-reset-password-code', (req, res) => {
  const email = (req.body.email || '').trim();
  if (!email) return res.json({ success: false, error: '请输入邮箱' });

  // 只允许已注册邮箱
  db.get("SELECT id, status FROM users WHERE email = ?", [email], (err, user) => {
    if (err) return res.json({ success: false, error: '系统繁忙，请稍后再试' });
    if (!user) return res.json({ success: false, error: '该邮箱未注册' });
    if (user.status === 0) return res.json({ success: false, error: '该账号已被封禁，无法找回密码' });

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const now = Date.now();
    const expiresAt = now + 10 * 60 * 1000;

    // 60 秒冷却
    db.get("SELECT created_at FROM password_codes WHERE email = ? AND purpose='reset'", [email], (err, row) => {
      if (row && row.created_at && (now - row.created_at) < 60 * 1000) {
        const sec = Math.ceil((60*1000 - (now - row.created_at)) / 1000);
        return res.json({ success: false, error: `操作太频繁，请 ${sec}s 后再试` });
      }

      db.run(
        "REPLACE INTO password_codes (email, purpose, code, expires_at, created_at) VALUES (?, 'reset', ?, ?, ?)",
        [email, code, expiresAt, now],
        () => {
          sendEmailNotification(
            email,
            '[站点] 找回密码验证码',
            `<p>您的验证码：<b style="font-size:20px;color:#18bfef">${code}</b></p><p>10分钟内有效，请勿泄露。</p>`
          );
          res.json({ success: true });
        }
      );
    });
  });
});

app.get('/forgot-password', (req, res) => {
    getSettingsMap((settings) => {
      res.render('forgot-password', { settings, error: null, msg: null });
    });
  });

  app.post('/forgot-password', async (req, res) => {
    const email = (req.body.email || '').trim();
    const code = (req.body.code || '').trim();
    const password = (req.body.password || '').trim();
    const password2 = (req.body.password2 || '').trim();
  
    const renderPage = (error=null, msg=null) => {
      getSettingsMap((settings) => {
        res.render('forgot-password', { settings, error, msg });
      });
    };
  
    if (!email || !code || !password || !password2) return renderPage('请完整填写邮箱、验证码与新密码');
    if (password.length < 6) return renderPage('新密码长度至少 6 位');
    if (password !== password2) return renderPage('两次输入的新密码不一致');
  
    db.get("SELECT status FROM users WHERE email = ?", [email], (err, user) => {
      if (err) return renderPage('系统繁忙，请稍后重试');
      if (!user) return renderPage('该邮箱未注册');
      if (user.status === 0) return renderPage('该账号已被封禁，无法找回密码');
  
      db.get("SELECT * FROM password_codes WHERE email=? AND purpose='reset'", [email], async (err, row) => {
        if (err || !row) return renderPage('验证码不存在或已失效，请重新发送');
        if (Date.now() > row.expires_at) return renderPage('验证码已过期，请重新发送');
        if (row.code !== code) return renderPage('验证码错误');
  
        const hashed = await bcrypt.hash(password, 10);
        db.run("UPDATE users SET password=? WHERE email=?", [hashed, email], (err) => {
          if (err) return renderPage('密码更新失败，请稍后重试');
          db.run("DELETE FROM password_codes WHERE email=? AND purpose='reset'", [email], () => {
            // ✅ 重置成功后跳回登录页，并显示成功提示
            return renderLoginUser(res, { msg: '密码已重置，请使用新密码登录。' });
          });
        });
      });
    });
  });

  app.post('/api/send-change-password-code', (req, res) => {
    if (!req.session.user && !isBlogger(req)) return res.json({ success:false, error:'请先登录' });
  
    const blogger = isBlogger(req) && req.session.user && req.session.user.id === BLOGGER_ID;
    const email = blogger ? NOTIFY_EMAIL : (req.session.user.email || '').trim();
    if (!email) return res.json({ success:false, error:'未找到当前账号邮箱' });
  
    const code = Math.floor(100000 + Math.random()*900000).toString();
    const now = Date.now();
    const expiresAt = now + 10*60*1000;
  
    db.get("SELECT created_at FROM password_codes WHERE email=? AND purpose='change'", [email], (err, row) => {
      if (row && row.created_at && (now - row.created_at) < 60*1000) {
        const sec = Math.ceil((60*1000 - (now-row.created_at))/1000);
        return res.json({ success:false, error:`操作太频繁，请 ${sec}s 后再试` });
      }
  
      db.run(
        "REPLACE INTO password_codes (email,purpose,code,expires_at,created_at) VALUES (?, 'change', ?, ?, ?)",
        [email, code, expiresAt, now],
        () => {
          sendEmailNotification(
            email,
            '[站点] 修改密码验证码',
            `<p>您的验证码：<b style="font-size:20px;color:#18bfef">${code}</b></p><p>10分钟内有效，请勿泄露。</p>`
          );
          res.json({ success:true });
        }
      );
    });
  });

  app.post('/profile/change-password', async (req, res) => {
    if (!req.session.user && !isBlogger(req)) return res.redirect('/login-user');
  
    const code = (req.body.code || '').trim();
    const password = (req.body.password || '').trim();
    const password2 = (req.body.password2 || '').trim();
  
    if (!code || !password || !password2) return res.redirect('/profile?pwd=empty');
    if (password.length < 6) return res.redirect('/profile?pwd=short');
    if (password !== password2) return res.redirect('/profile?pwd=nomatch');
  
    const blogger = isBlogger(req) && req.session.user && req.session.user.id === BLOGGER_ID;
    const email = blogger ? NOTIFY_EMAIL : (req.session.user.email || '').trim();
    if (!email) return res.redirect('/profile?pwd=noemail');
  
    db.get("SELECT * FROM password_codes WHERE email=? AND purpose='change'", [email], async (err, row) => {
      if (err || !row) return res.redirect('/profile?pwd=nocode');
      if (Date.now() > row.expires_at) return res.redirect('/profile?pwd=expired');
      if (row.code !== code) return res.redirect('/profile?pwd=badcode');
  
      const hashed = await bcrypt.hash(password, 10);
  
      // 博主前台登录使用后台口令（常量），不在 users 表，先不支持在 profile 修改
      if (blogger) {
        db.run("DELETE FROM password_codes WHERE email=? AND purpose='change'", [email], () => {
          return res.redirect('/profile?pwd=blogger');
        });
        return;
      }
  
      db.run("UPDATE users SET password=? WHERE email=?", [hashed, email], (err) => {
        if (err) return res.redirect('/profile?pwd=fail');
        db.run("DELETE FROM password_codes WHERE email=? AND purpose='change'", [email], () => {
          return res.redirect('/profile?pwd=success');
        });
      });
    });
  });
  

// --- 后台管理员认证中间件 ---
function checkAuth(req, res, next) {
    if (req.session.isAdmin) next();
    else res.redirect('/login');
}

// [修改] 获取文章数据函数 (支持首页/非首页不同数量的分页逻辑)
function getArticlesData(req, callback) {
    const category = req.query.category; 
    let page = parseInt(req.query.page) || 1; 
    if (page < 1) page = 1;

    // --- [核心配置] 分页数量设置 ---
    const limitPage1 = 5;   // 首页显示篇数 (建议奇数: 1置顶 + 4列表)
    const limitOther = 6;   // 后续页显示篇数 (建议偶数: 6列表)
    // ----------------------------

    let whereClause = "";
    let params = [];
    // 默认只显示已发布(status=1)的文章
    // 如果有分类筛选，则是 WHERE category=? AND status=1
    // 如果是全部，则是 WHERE status=1
    if (category && category !== 'all') {
        whereClause = "WHERE category = ? AND status = 1";
        params.push(category);
    } else {
        whereClause = "WHERE status = 1";
    }

    db.get(`SELECT count(*) as count FROM articles ${whereClause}`, params, (err, row) => {
        const totalCount = row ? row.count : 0;
        
        // 1. 计算总页数
        let totalPages = 1;
        if (totalCount > limitPage1) {
            // 总页数 = 1(首页) + 剩余文章除以后续页容量
            totalPages = 1 + Math.ceil((totalCount - limitPage1) / limitOther);
        } else if (totalCount === 0) {
            totalPages = 0;
        }

        // 2. 计算当前页的 limit 和 offset
        let limit, offset;
        
        if (page === 1) {
            limit = limitPage1;
            offset = 0;
        } else {
            limit = limitOther;
            // 偏移量 = 首页的数量 + (当前页码 - 2) * 后续页的数量
            // 例如：第2页开始时，跳过 limitPage1 篇
            // 第3页开始时，跳过 limitPage1 + limitOther 篇
            offset = limitPage1 + (page - 2) * limitOther;
        }

        let sql = `SELECT * FROM articles ${whereClause} ORDER BY priority DESC, id DESC LIMIT ? OFFSET ?`;
        const queryParams = [...params, limit, offset];

        db.all(sql, queryParams, (err, articles) => {
            const processedArticles = articles.map(art => ({ ...art, preview: stripHtml(art.content) }));
            callback({
                articles: processedArticles,
                currentPage: page,
                totalPages: totalPages,
                totalCount: totalCount,
                currentCategory: category || 'all'
            });
        });
    });
}


// --- 页面路由 ---

// 管理员登录
app.get('/login', (req, res) => { res.render('login', { error: null }); });
app.post('/login', (req, res) => {
    const { username, password } = req.body;
    if (username === ADMIN_USER && password === ADMIN_PASS) {
        return setBloggerSession(req, () => res.redirect('/admin'));
    } else {
        res.render('login', { error: '账号或密码错误' });
    }
});
app.get('/logout', (req, res) => { 
    req.session.destroy();
    res.redirect('/login'); 
});

// 首页
const { SitemapStream, streamToPromise } = require('sitemap');
const zlib = require('zlib');

// 站点根（建议固定成你域名，避免 req.get('host') 在反代下出错）
const SITE_ORIGIN = 'https://www.zhaoruoxin.cn';

app.get('/sitemap.xml', async (req, res) => {
  try {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    // 如果你愿意也可以 gzip：更省带宽
    // res.setHeader('Content-Encoding', 'gzip');

    const smStream = new SitemapStream({ hostname: SITE_ORIGIN });

    // 1) 首页
    smStream.write({ url: '/', changefreq: 'daily', priority: 1.0 });

    // 2) 已发布文章
    db.all(
      "SELECT id, date, created_at, status FROM articles WHERE status = 1 ORDER BY id DESC",
      (err, rows) => {
        if (err) {
          smStream.end();
          return res.status(500).send('sitemap error');
        }

        (rows || []).forEach(r => {
          // lastmod：优先用 created_at（你有时分秒），否则用 date
          const lastmod = (r.created_at && String(r.created_at).trim())
            ? String(r.created_at).trim().split(' ')[0]
            : (r.date || '');

          smStream.write({
            url: `/post/${r.id}`,
            changefreq: 'weekly',
            priority: 0.8,
            lastmod: lastmod || undefined
          });
        });

        smStream.end();

        streamToPromise(smStream)
          .then(sm => res.send(sm.toString()))
          .catch(() => res.status(500).send('sitemap build error'));
      }
    );
  } catch (e) {
    res.status(500).send('sitemap exception');
  }
});

app.get('/', (req, res) => {
    getArticlesData(req, (data) => {
        db.all("SELECT * FROM settings", (err, settingsRows) => {
            const settings = {};
            settingsRows.forEach(row => settings[row.key] = row.value);
            // 传递当前登录用户给前端 (req.session.user)
            if (req.session.isAdmin && req.session.user && req.session.user.id === BLOGGER_ID) {
                req.session.user.avatar = settings.blogger_avatar || req.session.user.avatar;
                req.session.user.signature = settings.blogger_signature || req.session.user.signature;
                req.session.user.nickname = settings.blogger_nickname || req.session.user.nickname;

              }
            res.render('index', { ...data, settings: settings, currentUser: req.session.user });
        });
    });
});

app.get('/api/articles', (req, res) => {
    getArticlesData(req, (data) => { res.set('Cache-Control', 'no-store'); res.json(data); });
});

// 文章详情页
app.get('/post/:id', (req, res) => {
    const articleId = req.params.id;
    // 只显示已发布的文章 (status=1) 或者 管理员可以看到所有
    // 暂时先保持原样，等后面做审核功能时再加 status=1 的过滤
    
    db.get("SELECT * FROM articles WHERE id = ?", [articleId], (err, article) => {
        if (!article) return res.send('文章不存在');
        // 业务规则：未发布文章只允许 作者本人 或 管理员 查看
        if (article.status !== 1) {
            const isAdmin = !!req.session.isAdmin;
            const isAuthor = req.session.user && article.author_id === req.session.user.id;
        
            if (!isAdmin && !isAuthor) {
                return res.status(403).send('该文章尚未发布');
            }
        }
        
        // [修改] 联表查询用户头像 (JOIN users)
        // 即使评论表里的 is_deleted=1，我们也要查出来，但在前端判断显示“已删除”
        const sql = `
            SELECT comments.*, users.avatar 
            FROM comments 
            LEFT JOIN users ON comments.user_id = users.id 
            WHERE comments.article_id = ? 
            ORDER BY comments.id ASC
        `;

        db.all(sql, [articleId], (err, comments) => {
            db.all("SELECT * FROM settings", (err, rows) => {
                const settings = {};
                rows.forEach(r => settings[r.key] = r.value);
                
                // 处理评论数据：如果 is_deleted=1，将内容替换为提示语
                // 注意：这里不在后端替换，建议在前端 ejs 判断，这样后端保留原始数据更灵活
                // 但为了安全，也可以在这里处理。我们选择在 EJS 里处理。
                const bloggerAvatar = settings['blogger_avatar'] || '/images/default-avatar.png';
                (comments || []).forEach(c => {
                if (c.is_admin) c.avatar = bloggerAvatar;   // 博主评论强制用博主头像
                });

                res.render('post', { 
                    article: article, 
                    settings: settings, 
                    comments: comments || [],
                    currentUser: req.session.user,
                    isAdmin: !!req.session.isAdmin
                  });
                  
            });
        });
    });
});

// --- [新增] 个人中心相关路由 ---
app.get('/user/:id', (req, res) => {
    const targetId = parseInt(req.params.id, 10);
    if (Number.isNaN(targetId)) return res.status(404).send('用户不存在');
  
    const viewer = req.session.user || null;
    const viewerId = viewer ? viewer.id : null;
  
    getUserPublicInfoById(targetId, (targetUser) => {
      if (!targetUser) return res.status(404).send('用户不存在或已停用');
  
      // 统计数
      countFollowers(targetId, (followerCount) => {
        countFollowing(targetId, (followingCount) => {
  
          // 关系状态（未登录就全 false）
          if (!viewerId) {
            return renderUserPage(false, false, followerCount, followingCount);
          }
  
          if (viewerId === targetId) {
            // 自己看自己：不需要关注按钮，直接允许看详情
            return renderUserPage(false, false, followerCount, followingCount, true);
          }
  
          checkFollow(viewerId, targetId, (iFollow) => {
            checkFollow(targetId, viewerId, (theyFollow) => {
              // 你要求“默认：关注后可看全部信息”，这里我们先把“评论列表”作为“全部信息”之一
              const canSeeDetails = !!iFollow || isBlogger(req);
              renderUserPage(iFollow, theyFollow, followerCount, followingCount, canSeeDetails);
            });
          });
        });
      });
  
      function renderUserPage(iFollow, theyFollow, followerCount, followingCount, canSeeDetails = false) {
        // 用户文章：只展示已发布（status=1）
        const aSql = `
          SELECT id, title, date, image
          FROM articles
          WHERE author_id = ? AND status = 1
          ORDER BY id DESC
          LIMIT 30
        `;
        db.all(aSql, [targetId], (err, articles) => {
  
          // 评论列表：只有关注者（或本人/博主）能看（你说“默认关注可看全部信息”，先这样实现）
          const cSql = `
            SELECT c.id, c.content, c.date, a.id AS article_id, a.title AS article_title
            FROM comments c
            LEFT JOIN articles a ON a.id = c.article_id
            WHERE c.user_id = ?
              AND (c.is_deleted IS NULL OR c.is_deleted != 1)
              AND a.status = 1
            ORDER BY c.id DESC
            LIMIT 50
          `;
  
          if (!canSeeDetails) {
            return res.render('user', {
              targetUser,
              articles: articles || [],
              comments: [],
              showComments: false,
              followerCount,
              followingCount,
              currentUser: viewer,
              iFollow,
              theyFollow
            });
          }
  
          db.all(cSql, [targetId], (err2, comments) => {
            res.render('user', {
              targetUser,
              articles: articles || [],
              comments: comments || [],
              showComments: true,
              followerCount,
              followingCount,
              currentUser: viewer,
              iFollow,
              theyFollow
            });
          });
        });
      }
    });
  });

  app.post('/follow/:id', requireLogin, (req, res) => {
    const targetId = parseInt(req.params.id, 10);
    if (Number.isNaN(targetId)) return res.redirect('back');
  
    const me = req.session.user;
    if (!me) return res.redirect('/login-user');
    if (me.id === targetId) return res.redirect(`/user/${targetId}`);
  
    // 目标用户必须存在（允许 0）
    getUserPublicInfoById(targetId, (targetUser) => {
      if (!targetUser) return res.redirect('back');
  
      db.run(
        "INSERT OR IGNORE INTO follows (follower_id, followee_id, created_at) VALUES (?, ?, datetime('now','localtime'))",
        [me.id, targetId],
        () => res.redirect(req.get('referer') || `/user/${targetId}`)
      );
    });
  });
  
  app.post('/unfollow/:id', requireLogin, (req, res) => {
    const targetId = parseInt(req.params.id, 10);
    if (Number.isNaN(targetId)) return res.redirect('back');
  
    const me = req.session.user;
    if (!me) return res.redirect('/login-user');
  
    db.run(
      "DELETE FROM follows WHERE follower_id = ? AND followee_id = ?",
      [me.id, targetId],
      () => res.redirect(req.get('referer') || `/user/${targetId}`)
    );
  });
  
  // 移除粉丝：删除 “对方 -> 我” 这条关注记录
  app.post('/remove-follower/:id', requireLogin, (req, res) => {
    const followerId = parseInt(req.params.id, 10);
    if (Number.isNaN(followerId)) return res.redirect('back');
  
    const me = req.session.user;
    if (!me) return res.redirect('/login-user');
  
    db.run(
      "DELETE FROM follows WHERE follower_id = ? AND followee_id = ?",
      [followerId, me.id],
      () => res.redirect(req.get('referer') || '/profile/followers')
    );
  });

  app.get('/profile/followers', requireLogin, (req, res) => {
    const me = req.session.user;
    const meId = me.id;
  
    const sql = `
      SELECT
        f.follower_id AS id,
        CASE 
        WHEN f.follower_id = 0 THEN COALESCE((SELECT value FROM settings WHERE key='blogger_nickname'), '${BLOGGER_NAME}')
        ELSE u.nickname
        END AS nickname
        ,
        CASE WHEN f.follower_id = 0 THEN (SELECT value FROM settings WHERE key='blogger_avatar') ELSE u.avatar END AS avatar,
        CASE WHEN f.follower_id = 0 THEN (SELECT value FROM settings WHERE key='blogger_signature') ELSE u.signature END AS signature,
        f.created_at AS created_at,
        EXISTS(
          SELECT 1 FROM follows f2
          WHERE f2.follower_id = ? AND f2.followee_id = f.follower_id
        ) AS i_follow
      FROM follows f
      LEFT JOIN users u ON u.id = f.follower_id
      WHERE f.followee_id = ?
      ORDER BY datetime(f.created_at) DESC
    `;
  
    db.all(sql, [meId, meId], (err, followers) => {
      countFollowers(meId, (followerCount) => {
        countFollowing(meId, (followingCount) => {
          res.render('followers', {
            currentUser: me,
            followerCount,
            followingCount,
            followers: followers || []
          });
        });
      });
    });
  });

  app.get('/profile/following', requireLogin, (req, res) => {
    const me = req.session.user;
    const meId = me.id;
  
    const sql = `
      SELECT
        f.followee_id AS id,
        CASE WHEN f.followee_id = 0
        THEN COALESCE((SELECT value FROM settings WHERE key='blogger_nickname'), '${BLOGGER_NAME}')
        ELSE u.nickname
        END AS nickname,
        CASE WHEN f.followee_id = 0 THEN (SELECT value FROM settings WHERE key='blogger_avatar') ELSE u.avatar END AS avatar,
        CASE WHEN f.followee_id = 0 THEN (SELECT value FROM settings WHERE key='blogger_signature') ELSE u.signature END AS signature,
        f.created_at AS created_at,
        EXISTS(
          SELECT 1 FROM follows f2
          WHERE f2.follower_id = f.followee_id AND f2.followee_id = ?
        ) AS they_follow
      FROM follows f
      LEFT JOIN users u ON u.id = f.followee_id
      WHERE f.follower_id = ?
      ORDER BY datetime(f.created_at) DESC
    `;
  
    db.all(sql, [meId, meId], (err, following) => {
      countFollowers(meId, (followerCount) => {
        countFollowing(meId, (followingCount) => {
          res.render('following', {
            currentUser: me,
            followerCount,
            followingCount,
            following: following || []
          });
        });
      });
    });
  });
  

// 1. 访问个人中心
app.get('/profile', (req, res) => {
    if (!req.session.user && !isBlogger(req)) return res.redirect('/login-user');
  
    const blogger = isBlogger(req) && req.session.user && req.session.user.id === BLOGGER_ID;
    const userId = blogger ? BLOGGER_ID : req.session.user.id;
  
    // 把后续渲染逻辑抽出来，博主/普通用户共用
    const renderProfile = (user) => {
        const commentSql = blogger
        ? `
            SELECT comments.*, articles.title as article_title
            FROM comments
            LEFT JOIN articles ON comments.article_id = articles.id
            WHERE comments.is_admin = 1
            ORDER BY comments.id DESC
          `
        : `
            SELECT comments.*, articles.title as article_title
            FROM comments
            LEFT JOIN articles ON comments.article_id = articles.id
            WHERE comments.user_id = ?
            ORDER BY comments.id DESC
          `;
  
      db.all(commentSql, [userId], (err, comments) => {
        const safeComments = comments || [];
  
        const aSql = `
          SELECT a.*, c.name AS category_name
          FROM articles a
          LEFT JOIN categories c ON a.category = c.value
          WHERE a.author_id = ?
          ORDER BY a.id DESC
        `;
  
        db.all(aSql, [userId], (err, userArticles) => {
            countFollowers(userId, (followerCount) => {
                countFollowing(userId, (followingCount) => {
                  // ✅ 处理修改密码的提示信息（来自 /profile/change-password 的跳转参数）
                    let pwdMsg = null;
                    let pwdErr = null;
                    switch (req.query.pwd) {
                    case 'success': pwdMsg = '密码修改成功'; break;
                    case 'empty': pwdErr = '请填写验证码和新密码'; break;
                    case 'short': pwdErr = '新密码长度至少 6 位'; break;
                    case 'nomatch': pwdErr = '两次输入的新密码不一致'; break;
                    case 'noemail': pwdErr = '未找到当前账号邮箱'; break;
                    case 'nocode': pwdErr = '请先发送验证码'; break;
                    case 'expired': pwdErr = '验证码已过期，请重新发送'; break;
                    case 'badcode': pwdErr = '验证码错误'; break;
                    case 'fail': pwdErr = '密码更新失败，请稍后重试'; break;
                    case 'blogger': pwdErr = '博主账号暂不支持在个人中心修改密码'; break;
                    default: break;
                    }

                    res.render('profile', {
                    user,
                    comments: safeComments,
                    userArticles: userArticles || [],
                    settings: { site_title: '个人中心' },
                    currentUser: req.session.user,
                    followerCount,
                    followingCount,
                    pwdMsg,
                    pwdErr,
                    isBloggerAccount: userId === BLOGGER_ID
                  });
                });
              });
              
        });
      });
    };
  
    // ✅ 博主：不查 users 表，直接用 session.user
    if (blogger) {
      const fakeUser = {
        id: BLOGGER_ID,
        email: NOTIFY_EMAIL,
        nickname: (req.session.user && req.session.user.nickname) ? req.session.user.nickname : BLOGGER_NAME,
        gender: '保密',
        avatar: (req.session.user && req.session.user.avatar) ? req.session.user.avatar : '/images/default-avatar.png',
        signature: (req.session.user && req.session.user.signature) ? req.session.user.signature : ''
      };
      return renderProfile(fakeUser);
    }
  
    // ✅ 普通用户：走原逻辑
    db.get("SELECT * FROM users WHERE id = ?", [userId], (err, user) => {
      if (err || !user) {
        req.session.user = null;
        return res.redirect('/login-user');
      }
      renderProfile(user);
    });
  });
  


// 2. 修改基本资料 (昵称查重 + 签名)
// [修改] 2. 修改基本资料 (昵称查重 + 签名 + 同步更新历史评论昵称)
app.post('/profile/update', (req, res) => {
    if (!req.session.user) return res.json({ success: false, error: '请先登录' });

    const { nickname, signature } = req.body;
    const userId = req.session.user.id;

    // 校验昵称是否为空
    if (!nickname || nickname.trim() === '') return res.json({ success: false, error: '昵称不能为空' });

    // 校验保留字
    const isBloggerAccount = (userId === BLOGGER_ID);

    // 普通用户禁用“博主/赵若昕”，博主本人允许
    const reservedWords = isBloggerAccount
    ? ['admin', 'root', 'system', '管理员']  // 博主自己放开“博主/赵若昕”
    : ['admin', 'root', 'system', '管理员', '博主', '赵若昕'];

    if (reservedWords.some(word => nickname.toLowerCase().includes(word))) {
    return res.json({ success: false, error: '昵称包含敏感词或保留字' });
    }


    // 查重：排除自己
    db.get("SELECT id FROM users WHERE nickname = ? AND id != ?", [nickname, userId], (err, row) => {
        if (row) return res.json({ success: false, error: '该昵称已被占用，请换一个' });

        // A. 更新用户表 (users)
        // A) 博主：写 settings（不写 users）
        if (userId === BLOGGER_ID) {
            const nick = String(nickname).trim();
            const sign = signature ? String(signature) : '';
        
            // 1) 写入 settings（不存在就插入，存在就更新）
            db.run(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('blogger_nickname', ?)",
            [nick],
            (err) => {
                if (err) return res.json({ success: false, error: '数据库错误' });
        
                db.run(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('blogger_signature', ?)",
                [sign],
                (err2) => {
                    if (err2) return res.json({ success: false, error: '数据库错误' });
        
                    // 2) 同步更新博主历史评论昵称：只改 is_admin=1，避免误伤 user_id=0 的别的脏数据
                    db.run(
                    "UPDATE comments SET name = ? WHERE is_admin = 1",
                    [nick],
                    (err3) => {
                        if (err3) console.error("同步博主历史评论失败:", err3);
        
                        // 3) 更新 session
                        req.session.user.nickname = nick;
                        req.session.user.signature = sign;
        
                        return res.json({ success: true });
                    }
                    );
                }
                );
            }
            );
        
            return;
        }
        
        // B) 普通用户：走原逻辑（写 users + 同步 comments）
        db.run("UPDATE users SET nickname = ?, signature = ? WHERE id = ?", [nickname, signature, userId], function(err) {
            if (err) return res.json({ success: false, error: '数据库错误' });
        
            db.run("UPDATE comments SET name = ? WHERE user_id = ?", [nickname, userId], (err) => {
            if(err) console.error("同步历史评论失败:", err);
        
            req.session.user.nickname = nickname;
            req.session.user.signature = signature;
            res.json({ success: true });
            });
        });
        
    });
});

// 3. 上传头像
app.post('/profile/avatar', upload.single('avatar'), async (req, res) => {
    if (!req.session.user) return res.json({ success: false, error: '请先登录' });
    if (!req.file) return res.json({ success: false, error: '请选择一张图片' });

    try {
        // 复用你已有的 saveCompressedImage 函数 (server.js里原本就有的)
        const imagePath = await saveCompressedImage(req.file.buffer, req.file.originalname);
        const userId = req.session.user.id;
        const fullPath = '/' + imagePath;

        // ✅ 如果是博主/管理员（id=0），头像存 settings，不存 users
        const blogger = isBlogger(req) && req.session.user && req.session.user.id === BLOGGER_ID;
        if (blogger) {
        db.run("UPDATE settings SET value = ? WHERE key = 'blogger_avatar'", [fullPath], (err) => {
            if (err) return res.json({ success: false, error: '头像更新失败' });

            req.session.user.avatar = fullPath; // 更新 session
            return res.json({ success: true, avatar: fullPath });
        });
        return;
        }

        // ---- 普通用户仍然写 users 表 ----
        db.run("UPDATE users SET avatar = ? WHERE id = ?", [fullPath, userId], (err) => {
        if (err) return res.json({ success: false, error: '头像更新失败' });

        req.session.user.avatar = fullPath;

        // ✅ 顺手把历史评论按邮箱绑定一下（无需重新登录）
        db.run(
            "UPDATE comments SET user_id = ? WHERE (user_id = 0 OR user_id IS NULL) AND email = ?",
            [userId, req.session.user.email],
            () => {}
        );

        res.json({ success: true, avatar: fullPath });
        });

    } catch (error) {
        res.json({ success: false, error: '图片处理失败' });
    }
});

// --- [新增] 用户投稿与审核路由 ---

// 1. 投稿页面
app.get('/article/submit', (req, res) => {
    if (!req.session.user) return res.redirect('/login-user');
    
    // 只查出允许投稿的分类 (allow_submit = 1)
    const blogger = isBlogger(req);

    const sql = blogger
    ? "SELECT * FROM categories ORDER BY priority DESC"
    : "SELECT * FROM categories WHERE allow_submit = 1 ORDER BY priority DESC";

    db.all(sql, (err, categories) => {
    res.render('submit', {
        user: req.session.user,
        categories: categories || [],
        settings: { site_title: blogger ? '发布文章' : '投稿' },
        currentUser: req.session.user,
        isBlogger: blogger
    });
    });

});

// 2. 处理投稿提交
app.post('/article/submit', upload.single('cover_image'), async (req, res) => {
    // ✅ 博主也允许（博主本质上就是 session.isAdmin 或 user.id===0）
    const blogger = isBlogger(req);
  
    // 普通用户必须登录；博主如果走 setBloggerSession 也会有 session.user
    if (!req.session.user && !blogger) return res.redirect('/login-user');
  
    let { title, content, category } = req.body;
    title = (title || '').trim();
    content = (content || '').trim();
    category = (category || '').trim();
  
    if (!title || !content || !category) {
      return res.send('<script>alert("标题/内容/分类不能为空");history.back();</script>');
    }
  
    // ✅ 普通用户兜底：再次校验分类是否允许投稿（防止手改表单）
    if (!blogger) {
      db.get("SELECT allow_submit FROM categories WHERE value = ?", [category], (err, row) => {
        if (err || !row) return res.send('<script>alert("分类不存在");history.back();</script>');
        if (row.allow_submit !== 1) return res.send('<script>alert("该分类不允许投稿");history.back();</script>');
        return doSubmit(); // 通过后继续
      });
    } else {
      return doSubmit();
    }
  
    async function doSubmit() {
      let imagePath = 'images/pic01.jpg'; // 默认封面
  
      // ✅ 复用你已有的 sharp 压缩逻辑（你原来怎么写就怎么留）
      if (req.file) {
        const filename = Date.now() + '-' + Math.round(Math.random() * 1E9) + '.jpg';
        const outPath = path.join(__dirname, 'public/uploads', filename);
  
        await sharp(req.file.buffer)
          .resize(1200, 1200, { fit: 'inside' })
          .jpeg({ quality: 80 })
          .toFile(outPath);
  
        imagePath = '/uploads/' + filename;
      }
  
      const date = moment().format('YYYY-MM-DD');
      const createdAt = moment().format('YYYY-MM-DD HH:mm:ss');
  
      // ✅ 关键：投稿内容也走 autoWrapVideo，和 edit 路由一致
      const finalContent = autoWrapVideo(content);
  
      // ✅ 关键：博主直接发布；普通用户待审核
      const status = blogger ? 1 : 0;
      const authorId = blogger ? BLOGGER_ID : req.session.user.id;
  
      const rejectReason = '';
      const reviewedAt = blogger ? createdAt : '';
      const reviewedBy = blogger ? BLOGGER_ID : 0;
  
      const sql = `
        INSERT INTO articles
        (title, date, created_at, content, image, category, author_id, status, reject_reason, reviewed_at, reviewed_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
  
      db.run(sql, [
        title, date, createdAt, finalContent, imagePath, category,
        authorId, status, rejectReason, reviewedAt, reviewedBy
      ], function (err) {
        if (err) {
          console.error(err);
          return res.send('<script>alert("投稿失败");history.back();</script>');
        }
  
        const newId = this.lastID;
  
        // ✅ 邮件：普通用户投稿 -> 通知博主；博主自己发文章就不必通知自己
        if (!blogger) {
          // 通知博主有新待审核
          sendEmailNotification(
            NOTIFY_EMAIL,
            `[新投稿待审核] ${req.session.user.nickname}`,
            `标题：${title}\n分类：${category}\n投稿时间：${createdAt}\n\n请到后台审核。`
          );
  
          // 给投稿用户一个回执
          if (req.session.user.email) {
            sendEmailNotification(
              req.session.user.email,
              `投稿已提交：${title}`,
              `你的文章已提交，正在审核中。\n提交时间：${createdAt}\n\n站点：zhaoruoxin.cn`
            );
          }
  
          return res.send('<script>alert("投稿成功！请等待管理员审核。"); window.location.href="/profile";</script>');
        }
  
        // ✅ 博主：直接跳文章页
        return res.redirect('/post/' + newId);
      });
    }
  });
  

// 3) 用户编辑被驳回的文章（页面）
app.get('/article/edit/:id', (req, res) => {
    if (!req.session.user) return res.redirect('/login-user');

    const id = req.params.id;
    const userId = req.session.user.id;

    db.get("SELECT * FROM articles WHERE id = ?", [id], (err, article) => {
        if (err || !article) return res.send('文章不存在');

        // 只能编辑自己的文章
        if (article.author_id !== userId) return res.status(403).send('无权限操作');

        // 只允许编辑“已驳回”的文章（符合你的业务要求）
        if (article.status !== 2) {
            return res.send('<script>alert("只有被驳回的文章才可以修改后重新提交。");location.href="/profile";</script>');
        }

        // 分类：既显示允许投稿的分类，也保证当前文章分类能显示出来
        const catSql = `
          SELECT * FROM categories 
          WHERE allow_submit = 1 OR value = ?
          ORDER BY priority DESC
        `;
        db.all(catSql, [article.category], (err, categories) => {
            res.render('submit_edit', {
                user: req.session.user,
                article,
                categories: categories || [],
                settings: { site_title: '修改投稿' },
                currentUser: req.session.user
            });
        });
    });
});

// 4) 用户提交修改（重新进入待审核）
app.post('/article/edit/:id', upload.single('cover_image'), async (req, res) => {
    if (!req.session.user) return res.send('请先登录');

    const id = req.params.id;
    const userId = req.session.user.id;

    const { title, content, category } = req.body;
    const newDate = moment().format('YYYY-MM-DD');
    const createdAt = moment().format('YYYY-MM-DD HH:mm:ss');
    const finalContent = autoWrapVideo(content);

    // 先查文章归属与状态
    db.get("SELECT * FROM articles WHERE id = ?", [id], async (err, article) => {
        if (err || !article) return res.send('文章不存在');

        if (article.author_id !== userId) return res.status(403).send('无权限操作');

        if (article.status !== 2) {
            return res.send('<script>alert("只有被驳回的文章才可以重新提交。");location.href="/profile";</script>');
        }

        // 封面：没上传就保留原封面
        let imagePath = article.image || 'images/pic01.jpg';
        if (req.file) {
            imagePath = await saveCompressedImage(req.file.buffer, req.file.originalname);
        }

        // 重新提交：status 回到 0；清空驳回原因；清空审核信息
        const sql = `
          UPDATE articles 
          SET title = ?, content = ?, category = ?, image = ?, date = ?, created_at = ?,
              status = 0, reject_reason = '', reviewed_at = '', reviewed_by = 0
          WHERE id = ?
        `;

        db.run(sql, [title, finalContent, category, imagePath, newDate, createdAt, id], (err) => {
            if (err) return res.send('更新失败：' + err.message);

            // 通知管理员：有用户重新提交
            if (transporter.options.auth.user && transporter.options.auth.pass) {
                const mailOptions = {
                    from: `"网站通知" <${transporter.options.auth.user}>`,
                    to: NOTIFY_EMAIL,
                    subject: '【重新投稿待审核】' + title,
                    text: `用户 ${req.session.user.nickname} 修改后重新提交了文章《${title}》，请前往后台审核。\n\n文章ID：${id}\n分类：${category}\n时间：${newDate}`
                };
                transporter.sendMail(mailOptions, (error) => {
                    if (error) console.log("邮件发送失败:", error);
                });
            } else {
                console.log("邮件未发送：SMTP_USER 或 SMTP_PASS 未配置");
            }

            res.send('<script>alert("已重新提交，等待管理员审核！");location.href="/profile";</script>');
        });
    });
});


// 3. 管理员审核通过
app.get('/admin/article/approve/:id', (req, res) => {
    if (!req.session.isAdmin) return res.redirect('/login');
    db.run("UPDATE articles SET status = 1 WHERE id = ?", [req.params.id], () => {
        res.redirect('/admin#article-list');
    });
});

// 4. 管理员驳回 (直接删除，或者你可以改为 status=2 代表驳回，这里先按删除处理)
app.get('/admin/article/reject/:id', (req, res) => {
    if (!req.session.isAdmin) return res.redirect('/login');
    // 这里复用删除接口即可，或者单独写逻辑
    res.redirect('/admin/delete/' + req.params.id);
});

// ================================
// ✅ 新审核流程：审核页（预览 + 通过/驳回）
// ================================

// A) 审核预览页
app.get('/admin/review/:id', (req, res) => {
    const id = req.params.id;

    const sql = `
        SELECT a.*, u.nickname AS author_nickname, u.email AS author_email
        FROM articles a
        LEFT JOIN users u ON a.author_id = u.id
        WHERE a.id = ?
    `;

    db.get(sql, [id], (err, article) => {
        if (err || !article) return res.send('文章不存在或数据库错误');

        // 分类用于展示名称（不是必须，但更直观）
        db.all("SELECT * FROM categories ORDER BY priority DESC", (err, categories) => {
            const cat = (categories || []).find(c => c.value === article.category);
            const categoryName = cat ? cat.name : (article.category || '未分类');

            res.render('review', {
                article,
                categoryName,
                categories: categories || []
            });
        });
    });
});


// B) 审核通过（POST）- ✅ 通过后邮件通知投稿用户
app.post('/admin/review/:id/approve', (req, res) => {
    const id = req.params.id;
    const reviewedAt = moment().format('YYYY-MM-DD HH:mm:ss');

    // 1) 先查文章 + 作者邮箱
    const infoSql = `
        SELECT a.id, a.title, a.author_id, u.email AS author_email, u.nickname AS author_nickname
        FROM articles a
        LEFT JOIN users u ON a.author_id = u.id
        WHERE a.id = ?
    `;
    db.get(infoSql, [id], (err, info) => {
        if (err || !info) return res.send('文章不存在或数据库错误');

        // 2) 更新状态
        db.run(
            "UPDATE articles SET status = 1, reject_reason = '', reviewed_at = ?, reviewed_by = 0 WHERE id = ?",
            [reviewedAt, id],
            (err) => {
                if (err) return res.send('审核通过失败：' + err.message);

                // 3) 发邮件（只给普通用户投稿发，博主自己发的不发）
                // 3) 发邮件（只给普通用户投稿发，博主自己发的不发）
                if (info.author_id !== 0 && info.author_email) {
                  const viewUrl = buildPostUrl(req, id);

                  (async () => {
                    try {
                      // ✅ 生成/命中缓存：二维码 + 海报
                      const qrPath = await ensureQrImage(id, viewUrl, false); // 想强制刷新就 true
                      const posterPath = await ensurePosterImage(
                        { id: info.id, title: info.title, image: null }, // image 可选：更严谨做法是再 SELECT a.image
                        viewUrl,
                        false
                      );

                      // ✅ 备用直链（有些邮箱客户端会屏蔽 cid 图片）
                      const qrUrl = `${getBaseUrl(req)}/share/qr/${id}.png`;
                      const posterUrl = `${getBaseUrl(req)}/share/poster/${id}.jpg`;

                      sendEmailNotificationRich(
                        info.author_email,
                        `【审核通过】《${info.title}》已发布`,
                        `
                          <div style="font-family:Microsoft YaHei,Arial;line-height:1.8;">
                            <h2>你的投稿已审核通过 ✅</h2>
                            <p>投稿标题：<b>${info.title}</b></p>
                            <p>审核时间：${reviewedAt}</p>
                            <p>文章链接：<a href="${viewUrl}" target="_blank">${viewUrl}</a></p>

                            <hr style="border:none;border-top:1px solid #eee;margin:16px 0;" />

                            <h3 style="margin:8px 0;">分享海报（可直接转发）</h3>
                            <p style="color:#666;margin:6px 0;">如看不到图片，可用下方直链打开/下载。</p>
                            <img src="cid:poster_${id}" style="width:100%;max-width:520px;border-radius:10px;border:1px solid #eee;" />

                            <h3 style="margin:18px 0 8px;">分享二维码</h3>
                            <img src="cid:qr_${id}" style="width:220px;height:220px;border:1px solid #eee;border-radius:10px;" />

                            <p style="margin-top:14px;">
                              海报直链：<a href="${posterUrl}" target="_blank">${posterUrl}</a><br/>
                              二维码直链：<a href="${qrUrl}" target="_blank">${qrUrl}</a>
                            </p>
                          </div>
                        `,
                        [
                          // ✅ 作为附件（同时 cid 内嵌）
                          { filename: `poster-${id}.jpg`, path: posterPath, cid: `poster_${id}` },
                          { filename: `qr-${id}.png`, path: qrPath, cid: `qr_${id}` },
                        ]
                      );
                    } catch (e) {
                      // 兜底：生成失败也别影响审核主流程
                      console.log('[share-mail] 海报/二维码生成或发送失败：', e.message);
                      sendEmailNotification(
                        info.author_email,
                        `【审核通过】《${info.title}》已发布`,
                        `
                          <div style="font-family:Microsoft YaHei,Arial;line-height:1.8;">
                            <h2>你的投稿已审核通过 ✅</h2>
                            <p>投稿标题：<b>${info.title}</b></p>
                            <p>审核时间：${reviewedAt}</p>
                            <p>文章链接：<a href="${viewUrl}" target="_blank">${viewUrl}</a></p>
                            <p style="color:#999;margin-top:18px;">（提示：分享海报生成失败，管理员后续会修复）</p>
                          </div>
                        `
                      );
                    }
                  })();
                }


                // 4) 回到待审核队列
                res.redirect('/admin?st=pending#article-list');
            }
        );
    });
});



// C) 审核驳回（POST，可填原因）- ✅ 驳回后邮件通知投稿用户
app.post('/admin/review/:id/reject', (req, res) => {
    const id = req.params.id;
    const reviewedAt = moment().format('YYYY-MM-DD HH:mm:ss');
    const reason = (req.body.reject_reason || '').trim();

    // 1) 先查文章 + 作者邮箱
    const infoSql = `
        SELECT a.id, a.title, a.author_id, u.email AS author_email, u.nickname AS author_nickname
        FROM articles a
        LEFT JOIN users u ON a.author_id = u.id
        WHERE a.id = ?
    `;
    db.get(infoSql, [id], (err, info) => {
        if (err || !info) return res.send('文章不存在或数据库错误');

        // 2) 更新状态（status=2 驳回）
        db.run(
            "UPDATE articles SET status = 2, reject_reason = ?, reviewed_at = ?, reviewed_by = 0 WHERE id = ?",
            [reason, reviewedAt, id],
            (err) => {
                if (err) return res.send('审核驳回失败：' + err.message);

                // 3) 发邮件（只给普通用户投稿发）
                if (info.author_id !== 0 && info.author_email) {
                    const baseUrl = getBaseUrl(req);
                    const editUrl = `${baseUrl}/article/edit/${id}`;
                    const safeReason = reason ? reason : '（管理员未填写原因）';

                    sendEmailNotification(
                        info.author_email,
                        `【审核未通过】《${info.title}》已驳回`,
                        `
                          <div style="font-family:Microsoft YaHei,Arial;line-height:1.8;">
                            <h2>你的投稿未通过审核 ❌</h2>
                            <p>投稿标题：<b>${info.title}</b></p>
                            <p>审核时间：${reviewedAt}</p>
                            <p>驳回原因：<span style="color:#e74c3c;"><b>${safeReason}</b></span></p>
                            <p>你可以修改后再次提交：<a href="${editUrl}" target="_blank">${editUrl}</a></p>
                            <p style="color:#999;margin-top:18px;">提示：修改后提交会重新进入“待审核”。</p>
                          </div>
                        `
                    );
                }

                // 4) 回到待审核队列
                res.redirect('/admin?st=pending#article-list');
            }
        );
    });
});

app.get('/comment/delete/:id/back', (req, res) => {
    res.redirect('/comment/delete/' + req.params.id);
  });
  

// [新增] 用户删除自己的评论 (软删除)
app.get('/comment/delete/:id', (req, res) => {
    if (!req.session.user) return res.send('请先登录');
  
    const commentId = req.params.id;
    const userId = req.session.user.id;
    const isAdmin = !!req.session.isAdmin && userId === 0;
  
    db.get("SELECT * FROM comments WHERE id = ?", [commentId], (err, comment) => {
      if (err || !comment) return res.send('评论不存在');
  
      // 普通用户只能删自己的；博主可删所有
      if (!isAdmin && comment.user_id !== userId) {
        return res.send('您没有权限删除这条评论');
      }
  
      db.run("UPDATE comments SET is_deleted = 1 WHERE id = ?", [commentId], () => {
        res.redirect('back');
      });
    });
  });
  

// [旧的评论接口 - 暂时保留，下阶段会废弃并替换为用户评论]
// [修改] 提交评论接口 (强制登录 + 实时封号检测)
app.post('/post/:id/comment', (req, res) => {
    const articleId = req.params.id;
    const { content, parent_id } = req.body;
    const finalParentId = parent_id ? parseInt(parent_id) : 0;
    const date = moment().format('YYYY-MM-DD HH:mm:ss');
  
    const blogger = isBlogger(req);
  
    // ✅ 普通用户必须登录；博主（isAdmin）也算“已登录”
    if (!req.session.user && !blogger) return res.send('请先登录后再评论');
  
    // 统一得到当前“发言者信息”
    const user = req.session.user || { id: BLOGGER_ID, nickname: BLOGGER_NAME, email: NOTIFY_EMAIL };
    const speakerName = (user.nickname && String(user.nickname).trim()) ? String(user.nickname).trim() : BLOGGER_NAME;

  
    // 真正执行插入（抽出来复用）
    const doInsert = () => {
      const isAdminFlag = blogger ? 1 : 0;
      const userId = blogger ? BLOGGER_ID : user.id;
      const name = speakerName; // 博主/普通用户都用当前会话昵称
      const email = blogger ? NOTIFY_EMAIL : user.email;
  
      db.run(
        "INSERT INTO comments (article_id, name, email, content, date, parent_id, user_id, is_admin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [articleId, name, email, content, date, finalParentId, userId, isAdminFlag],
        function (err) {
          if (err) return res.send('留言失败');
  
          // ✅ 邮件逻辑：博主发言不再给自己发“新评论通知”，但回复别人要通知对方
          if (blogger) {
            if (finalParentId > 0) {
              db.get("SELECT * FROM comments WHERE id = ?", [finalParentId], (err, parentComment) => {
                if (parentComment && parentComment.email && parentComment.email !== NOTIFY_EMAIL) {
                    sendEmailNotification(parentComment.email, `[博主回复] ${speakerName}`, `博主回复：${content}`);

                }
                return res.redirect('/post/' + articleId + '#comments');
              });
            } else {
              return res.redirect('/post/' + articleId + '#comments');
            }
            return;
          }
  
          // ---- 普通用户原逻辑保留 ----
          if (finalParentId === 0) {
            if (user.email !== NOTIFY_EMAIL) sendEmailNotification(NOTIFY_EMAIL, `[新评论] ${user.nickname}`, content);
          } else {
            sendEmailNotification(NOTIFY_EMAIL, `[新回复] ${user.nickname}`, content);
  
            db.get("SELECT * FROM comments WHERE id = ?", [finalParentId], (err, parentComment) => {
              if (parentComment && parentComment.email) {
                const isSelfReply = (user.id === parentComment.user_id) || (user.email === parentComment.email);
                if (!isSelfReply) {
                  sendEmailNotification(parentComment.email, `[回复提醒] 您的评论有了新回复`, `有人回复了您：${content}`);
                }
              }
            });
          }
  
          res.redirect('/post/' + articleId + '?status=success#comments');
        }
      );
    };
  
    // ✅ 博主直接插入，不做 users.status 检测（因为 id=0 并不存在于 users 表）
    if (blogger) return doInsert();
  
    // ---- 普通用户继续走封号实时检测 ----
    db.get("SELECT status FROM users WHERE id = ?", [req.session.user.id], (err, dbUser) => {
      if (err) return res.send('系统繁忙，请稍后再试');
      if (!dbUser || dbUser.status === 0) {
        req.session.user = null;
        return renderLoginUser(res, { error: '您的账号已被封禁，已强制下线。' });
      }
      doInsert();
    });
  });
  

// --- 后台管理路由 ---
app.use('/admin', checkAuth);
// [新增] 封禁/解封用户
app.get('/admin/user/ban/:id', (req, res) => {
    db.run("UPDATE users SET status = CASE WHEN status = 1 THEN 0 ELSE 1 END WHERE id = ?", [req.params.id], () => res.redirect('/admin#user-manage'));
});

// [新增] 删除用户
app.get('/admin/user/delete/:id', (req, res) => {
    db.run("DELETE FROM users WHERE id = ?", [req.params.id], () => res.redirect('/admin#user-manage'));
});

// [新增] 修改用户昵称
app.post('/admin/user/update', (req, res) => {
    const id = parseInt(req.body.id, 10);
    const nicknameRaw = (req.body.nickname || '').trim();

    // 简单兜底：限制长度，避免空值
    const nickname = nicknameRaw.substring(0, 32);

    // 保存后回到原页面（保留搜索、分页、锚点等）
    const back = req.get('Referer') || '/admin#user-manage';
    if (!id || !nickname) return res.redirect(back);

    db.run("UPDATE users SET nickname = ? WHERE id = ?", [nickname, id], (err) => {
        if (err) console.error('更新昵称失败:', err);
        res.redirect(back);
    });
});

app.post('/admin/user/password', async (req, res) => {
    const id = parseInt(req.body.id, 10);
    const password = (req.body.password || '').trim();
    const back = req.get('Referer') || '/admin#user-manage';
  
    if (!id) return res.redirect(back);
    if (!password || password.length < 6) return res.redirect(back);
  
    try {
      const hashed = await bcrypt.hash(password, 10);
      db.run('UPDATE users SET password = ? WHERE id = ?', [hashed, id], (err) => {
        if (err) console.error('管理员重置密码失败:', err);
        res.redirect(back);
      });
    } catch (e) {
      console.error('bcrypt error:', e);
      res.redirect(back);
    }
  });
  

// 管理员回复
app.post('/admin/comment/reply', (req, res) => {
    const { article_id, parent_id, content } = req.body;
    const date = moment().format('YYYY-MM-DD HH:mm:ss');
  
    // 用当前博主昵称（后台一般有 session.user）
    const safeName = (req.session.user && req.session.user.nickname && String(req.session.user.nickname).trim())
      ? String(req.session.user.nickname).trim()
      : BLOGGER_NAME;
  
    db.run(
      "INSERT INTO comments (article_id, name, email, content, date, parent_id, user_id, is_admin) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
      [article_id, safeName, NOTIFY_EMAIL, content, date, parent_id, BLOGGER_ID],
      function(err) {
        if (err) return res.send('回复失败');
        db.get("SELECT * FROM comments WHERE id = ?", [parent_id], (err, parentComment) => {
          if (parentComment && parentComment.email) {
            sendEmailNotification(parentComment.email, `[博主回复] ${safeName}`, `博主回复：${content}`);
          }
          res.redirect('/admin#comment-manage');
        });
      }
    );
  });
  

// [升级] 后台首页：支持文章和评论的双重分页与搜索
app.get('/admin', (req, res) => {
    // --- A. 文章参数 ---
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10; // <--- 这里是默认值
    const search = req.query.q ? req.query.q.trim() : '';
    const categoryFilter = req.query.cat ? req.query.cat.trim() : '';
    const statusFilter = req.query.st ? req.query.st.trim() : ''; // '' | 'pending' | 'published'

    
    // --- B. 评论参数 (新功能) ---
    const c_page = parseInt(req.query.c_page) || 1;
    const c_limit = parseInt(req.query.c_limit) || 10;  // <--- 这里是默认值
    const c_q = req.query.c_q ? req.query.c_q.trim() : ''; // 评论内容搜索
    const c_uid = req.query.c_uid ? req.query.c_uid.trim() : ''; // 按用户ID筛
    const c_aid = req.query.c_aid ? req.query.c_aid.trim() : ''; // 按文章ID筛

    // --- C. 用户搜索参数 ---
    const userSearch = req.query.uq ? req.query.uq.trim() : '';

    // 1. 构建文章查询
    let whereParts = []; let params = [];
    if (search) { whereParts.push("a.title LIKE ?"); params.push(`%${search}%`); }
    if (categoryFilter) { whereParts.push("a.category = ?"); params.push(categoryFilter); }
    // 状态筛选：pending=待审核(status=0), published=已发布(status=1)
    if (statusFilter === 'pending') { 
        whereParts.push("a.status = 0"); 
    } else if (statusFilter === 'published') { 
        whereParts.push("a.status = 1"); 
    }
    const whereSql = whereParts.length > 0 ? "WHERE " + whereParts.join(" AND ") : "";

    // 2. 构建评论查询 (新逻辑)
    let c_whereParts = []; let c_params = [];
    if (c_q) { c_whereParts.push("(content LIKE ? OR name LIKE ?)"); c_params.push(`%${c_q}%`, `%${c_q}%`); }
    if (c_uid) { c_whereParts.push("user_id = ?"); c_params.push(c_uid); }
    if (c_aid) { c_whereParts.push("article_id = ?"); c_params.push(c_aid); }
    const c_whereSql = c_whereParts.length > 0 ? "WHERE " + c_whereParts.join(" AND ") : "";

    // 3. 构建用户查询
    let userWhere = ""; let userParams = [];
    if (userSearch) { userWhere = "WHERE nickname LIKE ? OR email LIKE ?"; userParams.push(`%${userSearch}%`, `%${userSearch}%`); }

    // --- 执行嵌套查询 ---
    // 第一步：查文章总数
    db.get(`SELECT count(*) as count FROM articles a ${whereSql}`, params, (err, row) => {
        const totalCount = row ? row.count : 0;
        const totalPages = Math.ceil(totalCount / limit) || 1;
        const offset = (page - 1) * limit;

        // 第二步：查文章列表
        const articleSql = `
        SELECT a.*, 
                u.nickname AS author_nickname,
                u.email    AS author_email
        FROM articles a
        LEFT JOIN users u ON a.author_id = u.id
        ${whereSql}
        ORDER BY a.priority DESC, a.id DESC
        LIMIT ? OFFSET ?
        `;
        db.all(articleSql, [...params, limit, offset], (err, articles) => {
            
            // 第三步：查评论总数 (用于评论分页)
            db.get(`SELECT count(*) as count FROM comments ${c_whereSql}`, c_params, (err, c_row) => {
                const c_totalCount = c_row ? c_row.count : 0;
                const c_totalPages = Math.ceil(c_totalCount / c_limit) || 1;
                const c_offset = (c_page - 1) * c_limit;

                // 第四步：查评论列表 (带上文章标题)
                const c_sql = `SELECT comments.*, articles.title as article_title 
                               FROM comments 
                               LEFT JOIN articles ON comments.article_id = articles.id 
                               ${c_whereSql} 
                               ORDER BY comments.id DESC LIMIT ? OFFSET ?`;
                
                db.all(c_sql, [...c_params, c_limit, c_offset], (err, comments) => {
                    
                    // 第五步：查用户列表
                    db.all(`SELECT * FROM users ${userWhere} ORDER BY id DESC`, userParams, (err, users) => {
                        db.all("SELECT * FROM settings", (err, settingsRows) => {
                            const settings = {};
                            settingsRows.forEach(row => settings[row.key] = row.value);
                            
                            res.render('admin', { 
                                articles, 
                                comments: comments || [], 
                                users: users || [],
                                settings, 
                                // 文章分页数据
                                pagination: { page, limit, totalPages, totalCount }, 
                                filters: { search, category: categoryFilter, status: statusFilter, userSearch },
                                // [新增] 评论分页与筛选数据
                                c_pagination: { page: c_page, limit: c_limit, totalPages: c_totalPages, totalCount: c_totalCount },
                                c_filters: { q: c_q, uid: c_uid, aid: c_aid }
                            });
                        });
                    });
                });
            });
        });
    });
});

// [修改] 后台删除评论 (改为软删除)
app.get('/admin/comment/delete/:id', (req, res) => {
    // 方案B：不物理删除，只标记为已删除
    db.run("UPDATE comments SET is_deleted = 1 WHERE id = ?", [req.params.id], function(err) {
        if (err) console.error(err);
        res.redirect('/admin#comment-manage');
    });
});

// 文章增删改逻辑 (保持不变)
app.post('/admin/add', upload.single('cover_image'), async (req, res) => {
    const { title, date, content, priority, category } = req.body;
    let imagePath = 'images/pic01.jpg'; 
    if (req.file) imagePath = await saveCompressedImage(req.file.buffer, req.file.originalname);
    const finalContent = autoWrapVideo(content);
    const createdAt = moment().format('YYYY-MM-DD HH:mm:ss');
    db.run("INSERT INTO articles (title, date, created_at, content, image, priority, category, author_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1)",
        [title, date, createdAt, finalContent, imagePath, priority||0, category||''],
        () => res.redirect('/admin#article-list')
    );

});

app.post('/admin/upload-image', upload.single('file'), async (req, res) => {
    if (req.file) {
        const imagePath = await saveCompressedImage(req.file.buffer, req.file.originalname);
        res.json({ location: '/' + imagePath });
    } else { res.status(400).json({ error: 'Upload failed' }); }
});

// ✅ 给普通用户投稿/编辑用的 TinyMCE 图片上传接口
app.post('/upload-image', upload.single('file'), async (req, res) => {
    // 必须登录（管理员也算）
    if (!req.session.user && !req.session.isAdmin) {
        return res.status(401).json({ error: 'not login' });
    }

    if (req.file) {
        const imagePath = await saveCompressedImage(req.file.buffer, req.file.originalname);
        return res.json({ location: '/' + imagePath });
    }
    res.status(400).json({ error: 'Upload failed' });
});


app.post('/admin/category/add', (req, res) => {
    // checkbox 选中传过来是 'on'，没选中是 undefined
    const allowSubmit = req.body.allow_submit === 'on' ? 1 : 0;
    db.run("INSERT INTO categories (name, value, priority, allow_submit) VALUES (?, ?, ?, ?)", 
        [req.body.name, req.body.value, req.body.priority, allowSubmit], 
        () => res.redirect('/admin#category-manage')
    ); 
});
app.post('/admin/category/update', (req, res) => { 
    const allowSubmit = req.body.allow_submit === 'on' ? 1 : 0;
    db.run("UPDATE categories SET name = ?, value = ?, priority = ?, allow_submit = ? WHERE id = ?", 
        [req.body.name, req.body.value, req.body.priority, allowSubmit, req.body.id], 
        () => res.redirect('/admin#category-manage')
    ); 
});
app.get('/admin/category/delete/:id', (req, res) => { db.run("DELETE FROM categories WHERE id = ?", req.params.id, () => res.redirect('/admin#category-manage')); });
app.get('/admin/delete/:id', (req, res) => { db.run("DELETE FROM articles WHERE id = ?", req.params.id, () => res.redirect('/admin#article-list')); });
// ==========================================
// [修复 1] 进入编辑页面路由 (GET)
// ==========================================
app.get('/admin/edit/:id', (req, res) => {
    // 1. 权限检查
    if (!req.session.isAdmin) return res.redirect('/login');
    
    const articleId = req.params.id;

    // 2. 先查文章
    db.get("SELECT * FROM articles WHERE id = ?", [articleId], (err, article) => {
        if (err || !article) return res.send('文章不存在或数据库错误');

        // 3. [关键] 再查分类 (你的 edit.ejs 下拉菜单需要 categories 变量)
        db.all("SELECT * FROM categories ORDER BY priority DESC", (err, categories) => {
            if (err) return res.send('分类数据读取失败');

            // 4. 渲染页面
            res.render('edit', { 
                article: article, 
                categories: categories || [] 
            });
        });
    });
});

// ==========================================
// [修复 2] 提交文章修改路由 (POST)
// 注意：这里匹配你的 edit.ejs -> action="/admin/edit/:id"
// ==========================================
app.post('/admin/edit/:id', upload.single('cover_image'), async (req, res) => {
    if (!req.session.isAdmin) return res.redirect('/login');
  
    const id = req.params.id;
    const { title, date, content, category, priority } = req.body;
    const finalContent = autoWrapVideo(content); // ✅ 补回视频自动包裹
  
    try {
      let sql, params;
  
      if (req.file) {
        const imagePath = await saveCompressedImage(req.file.buffer, req.file.originalname);
        sql = "UPDATE articles SET title=?, date=?, content=?, category=?, priority=?, image=? WHERE id=?";
        params = [title, date, finalContent, category, priority, imagePath, id];
      } else {
        sql = "UPDATE articles SET title=?, date=?, content=?, category=?, priority=? WHERE id=?";
        params = [title, date, finalContent, category, priority, id];
      }
  
      db.run(sql, params, (err) => {
        if (err) return res.send('数据库更新失败: ' + err.message);
        res.redirect('/admin#article-list');
      });
    } catch (e) {
      res.send('处理失败: ' + e.message);
    }
  });
  
  

app.post('/admin/settings', (req, res) => {
    db.run("UPDATE settings SET value = ? WHERE key = 'site_title'", [req.body.site_title]);
    db.run("UPDATE settings SET value = ? WHERE key = 'intro_text'", [req.body.intro_text], () => res.redirect('/admin'));
});

app.listen(PORT, () => console.log(`网站运行中: http://localhost:${PORT}`));
