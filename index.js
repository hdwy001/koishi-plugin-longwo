'use strict';
// longwo.me 群 Bot（Koishi 4 插件，纯 JS、无额外依赖，内存占用很小）
// 网站只认令牌：令牌在「管理后台 → 站长设置 → Bot 接入」生成，功能开关也在那里。
const fs = require('node:fs');
const path = require('node:path');
const { Schema, h } = require('koishi');
const { createUpdater } = require('./update.js');
const { createTweets } = require('./tweet.js');
const { version: RUNNING } = require('./package.json');

exports.name = 'longwo';

exports.Config = Schema.object({
  endpoint: Schema.string().default('https://longwo.me/api/bot').description('网站 Bot 接口地址（后台「Bot 接入」里复制）'),
  token: Schema.string().role('secret').required().description('Bot 令牌（只在生成时显示一次）'),
  groups: Schema.array(String)
    .role('table')
    .description('Bot 工作的群，写成「平台:群号」，例如 onebot:123456789。通知发到这些群；绑定、存图也只在这些群里有效'),
  adminChannels: Schema.array(String)
    .role('table')
    .default([])
    .description('管理员频道（群或私聊），写成「平台:频道号」。待审核、退群提醒只发这里；「升级」指令也只在这里有效'),
  pollSeconds: Schema.natural().min(30).max(600).default(60).description('多久去网站检查一次新消息（秒）'),
  remindMinutes: Schema.array(Schema.natural()).default([60, 10]).description('日程开始前多少分钟提醒，留空就不提醒'),
  welcome: Schema.boolean().default(true).description('新人进群时发一条认证说明'),
});

const TZ = 'Asia/Shanghai';
const fmtTime = (iso, allDay) =>
  new Date(iso).toLocaleString('zh-CN', {
    timeZone: TZ,
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    ...(allDay ? {} : { hour: '2-digit', minute: '2-digit', hour12: false }),
  });

// 图片和文字在同一条消息里时，Koishi 会把 <img src="…"/>、<at id="…"/> 一起塞进「名字」，先去掉。
// 名字里的 #标签 原样交给网站拆分，规则和网页上传一致
const MESSAGE_ELEMENT =
  /<\/?(?:img|image|at|sharp|face|mface|audio|video|file|quote|author|message|forward|json|[a-z][\w-]*:[\w-]+)(?=[\s/>]|$)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^>"'])*(?:>|$)/gi;
const cleanCaption = (text) => h.unescape(String(text || '').replace(MESSAGE_ELEMENT, ' ')).replace(/\s+/g, ' ').trim();

exports.apply = (ctx, config) => {
  const logger = ctx.logger('longwo');
  const base = config.endpoint.replace(/\/+$/, '') + '/v1';
  const headers = { Authorization: `Bearer ${config.token}` };
  const groups = new Set(config.groups || []);
  const inGroup = (session) => session.guildId && groups.has(`${session.platform}:${session.guildId}`);
  const nickOf = (session) => session.author?.nick || session.author?.name || session.username || '';
  const stateFile = path.join(ctx.baseDir, 'data', 'longwo-bot.json');

  // 出错时把网站返回的中文提示交给用户
  async function api(method, p, body, opts) {
    try {
      return method === 'GET' ? await ctx.http.get(base + p, { headers, ...opts }) : await ctx.http.post(base + p, body, { headers });
    } catch (err) {
      const data = err?.response?.data;
      const msg = (data && typeof data === 'object' && data.error) || '网站暂时连不上，稍后再试';
      throw Object.assign(new Error(msg), { status: err?.response?.status });
    }
  }
  const reply = (fn) => async (argv, ...rest) => {
    try {
      return await fn(argv, ...rest);
    } catch (err) {
      return err.status === 403 && /没有在站长设置里开启/.test(err.message) ? '这个功能还没开启。' : err.message;
    }
  };

  // ---------- 状态：通知游标、已提醒的日程（存一个小文件，重启不重复发） ----------
  let state = { cursor: '', reminded: {} };
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) };
  } catch {}
  const save = () => {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(state));
    } catch (err) {
      logger.warn('保存状态失败 %s', err.message);
    }
  };

  const toGroups = (content) => groups.size && ctx.broadcast([...groups], content);
  const toAdmins = (content) => config.adminChannels.length && ctx.broadcast(config.adminChannels, content);

  function render(e) {
    switch (e.type) {
      case 'photo':
        return h('message', [h.text(`📷 ${e.uploader} 上传了《${e.title}》\n${e.url}\n`), h.image(e.image)]);
      case 'members_photos':
        return `🔒 成员相册新增 ${e.count} 张，登录网站查看：${e.url}`;
      case 'announcement':
        return e.title ? `📢 新${e.category || '公告'}：${e.title}\n${e.url}` : `📢 有一条新的成员公告，登录网站查看：${e.url}`;
      case 'event':
        return e.title
          ? `🗓 新日程：${e.title}｜${fmtTime(e.starts_at)}${e.location ? `｜${e.location}` : ''}\n${e.url}`
          : `🗓 有一项新的成员日程（${fmtTime(e.starts_at)}），登录网站查看：${e.url}`;
      case 'guestbook':
        return `💬 ${e.author} 在留言板说：${e.excerpt}\n${e.url}`;
      default:
        return null;
    }
  }

  async function poll() {
    try {
      const feed = await api('GET', `/feed${state.cursor ? `?cursor=${encodeURIComponent(state.cursor)}` : ''}`);
      state.cursor = feed.cursor;
      for (const e of feed.events) {
        if (e.audience === 'admin') {
          if (e.type === 'review_pending') await toAdmins(`🛂 有 ${e.count} 个认证申请待审核：${e.url}`);
          continue;
        }
        const msg = render(e);
        if (msg) await toGroups(msg);
      }
    } catch (err) {
      if (err.status !== 403) logger.warn('检查新消息失败：%s', err.message);
    }
    await remind();
    save();
  }

  async function remind() {
    const mins = (config.remindMinutes || []).filter((m) => m > 0);
    if (!mins.length) return;
    try {
      const { events } = await api('GET', `/schedule?hours=${Math.ceil(Math.max(...mins) / 60) + 1}`);
      const now = Date.now();
      for (const e of events) {
        const left = (new Date(e.starts_at) - now) / 60000;
        if (left <= 0) continue;
        // 已进入的提醒档里最近的一档；同时进入多档时只提醒一次，其余记为已提醒
        const due = mins.filter((m) => left <= m);
        const keys = due.map((m) => `${e.id}:${m}:${e.starts_at}`);
        if (!due.length || keys.every((k) => state.reminded[k])) continue;
        for (const k of keys) state.reminded[k] = now;
        await toGroups(`⏰ ${Math.round(left)} 分钟后：${e.title}${e.location ? `｜${e.location}` : ''}（${fmtTime(e.starts_at, e.all_day)}）`);
      }
      for (const [k, at] of Object.entries(state.reminded)) if (now - at > 3 * 86400000) delete state.reminded[k];
    } catch (err) {
      if (err.status !== 403) logger.warn('读取日程失败：%s', err.message);
    }
  }

  ctx.on('ready', () => {
    poll();
    ctx.setInterval(poll, config.pollSeconds * 1000);
  });

  // ---------- 查询指令 ----------
  ctx.command('longwo', 'longwo.me 相册');

  ctx.command('longwo/日程 [天数:natural]', '接下来的日程').action(
    reply(async (_, days = 7) => {
      const d = await api('GET', `/schedule?hours=${Math.min(Math.max(days, 1), 31) * 24}`);
      if (!d.events.length) return `接下来 ${days} 天没有日程${d.hidden ? `（另有 ${d.hidden} 项成员日程，登录网站查看）` : ''}。\n${d.url}`;
      const lines = d.events.map((e) => `· ${fmtTime(e.starts_at, e.all_day)}  ${e.title}${e.location ? `｜${e.location}` : ''}`);
      if (d.hidden) lines.push(`（另有 ${d.hidden} 项成员日程，登录网站查看）`);
      return `接下来 ${days} 天：\n${lines.join('\n')}\n${d.url}`;
    }),
  );

  ctx.command('longwo/最新', '最近上传的公开照片').action(
    reply(async () => {
      const { photos } = await api('GET', '/photos/latest?n=5');
      if (!photos.length) return '公开相册还没有照片。';
      return photos.map((p, i) => `${i + 1}. 《${p.title}》 ${p.uploader}\n   ${p.url}`).join('\n');
    }),
  );

  ctx.command('longwo/随机一张', '随机看一张公开合照').action(
    reply(async () => {
      const { photo } = await api('GET', '/photos/random');
      if (!photo) return '公开相册还没有照片。';
      return h('message', [h.image(photo.image), h.text(`《${photo.title}》 ${photo.uploader}\n${photo.url}`)]);
    }),
  );

  ctx.command('longwo/随机成员图', '随机看一张成员相册的图（不含 NSFW），只能在群里用').action(
    reply(async ({ session }) => {
      if (!inGroup(session)) return '请在群里看成员图。';
      const { photo } = await api('GET', '/photos/random-member');
      if (!photo) return '成员相册里还没有能发的照片。';
      const data = await api('GET', `/photos/member/${photo.id}/image`, null, { responseType: 'arraybuffer' });
      return h('message', [h.image(data, photo.mime), h.text(`《${photo.title}》 ${photo.uploader}\n${photo.url}`)]);
    }),
  );

  ctx.command('longwo/成员 <名字:text>', '查站内成员').action(
    reply(async (_, name) => {
      if (!name) return '用法：成员 名字';
      const { members } = await api('GET', `/members?q=${encodeURIComponent(name.trim())}`);
      if (!members.length) return `没找到叫「${name}」的成员。`;
      return members.map((m) => `${m.name}｜${m.rank}${m.groups ? `｜${m.groups}` : ''}${m.since ? `｜${m.since} 加入` : ''}`).join('\n');
    }),
  );

  ctx.command('longwo/插件 <关键词:text>', '搜索插件库').action(
    reply(async (_, q) => {
      if (!q) return '用法：插件 关键词';
      const d = await api('GET', `/plugins?q=${encodeURIComponent(q.trim())}`);
      if (!d.plugins.length) return `插件库里没找到「${q}」。\n${d.url}`;
      return `${d.plugins.map((p) => `· ${p.name}（${p.category}）${p.summary}`).join('\n')}\n${d.url}`;
    }),
  );

  // 仓库地址在网站上只给成员看，所以只在配置的群里回答
  const REPO_LANG = { zh: '简中版', tw: '繁中版', en: '英文版' };
  ctx
    .command('longwo/仓库 <插件名:text>', '查插件的仓库地址，有简中、繁中、英文版的分开列')
    .example('仓库 Penumbra')
    .action(
      reply(async ({ session }, q) => {
        if (!inGroup(session)) return '请在群里查询仓库。';
        if (!q) return '用法：仓库 插件名';
        const d = await api('GET', `/plugins?q=${encodeURIComponent(q.trim())}`);
        const found = d.plugins.filter((p) => p.repos?.length).slice(0, 3);
        if (!found.length) return `${d.plugins.length ? `「${d.plugins[0].name}」还没有登记仓库地址` : `插件库里没找到「${q}」`}。\n${d.url}`;
        const lines = found.map((p) =>
          [p.name, ...p.repos.map((r) => `· ${[REPO_LANG[r.lang], r.name].filter(Boolean).join(' ') || '仓库'}：${r.url}`)].join('\n'),
        );
        return `${lines.join('\n')}\n${d.url}`;
      }),
    );

  ctx.command('longwo/找mod <描述:text>', '用中文找 XMA 上的 mod').action(
    reply(async (_, q) => {
      if (!q) return '用法：找mod 猫魅 泳装';
      const d = await api('GET', `/modsearch?q=${encodeURIComponent(q.trim())}`);
      if (!d.queries.length) return `词表里没认出「${q}」，可以到网站上让 AI 换个说法，或者补充词表：\n${d.url}`;
      const lines = [`认出了：${d.groups.map((g) => `${g.zh}→${g.en[0]}`).join('，')}`];
      if (d.unknown.length) lines.push(`没认出：${d.unknown.join('、')}`);
      lines.push(...d.queries.slice(0, 4).map((x) => `· ${x.text}\n  ${x.url}`));
      return lines.join('\n');
    }),
  );

  // ---------- 绑定与认证 ----------
  ctx.command('longwo/绑定 [绑定码:string]', '绑定网站账号，没有账号会自动注册。只用过 Discord、X、QQ 互联登录的要带上个人页的绑定码').action(
    reply(async ({ session }, code) => {
      if (!inGroup(session)) return '请在群里发送绑定码。';
      const r = await api('POST', '/link', { platform: session.platform, uid: session.userId, code: String(code || '').trim(), nickname: nickOf(session), register: true });
      try {
        await session.bot.deleteMessage?.(session.channelId, session.messageId);
      } catch {}
      if (r.registered) return `${h.at(session.userId)} 已注册新账号「${r.name}」并绑定。要上网站时，在登录页点「获取登录码」，发到群里就能登录。`;
      if (r.verified) return `${h.at(session.userId)} 绑定成功，「${r.name}」已通过成员认证，刷新网站就能看到成员相册了。`;
      if (r.already_verified) return `${h.at(session.userId)} 已绑定网站账号「${r.name}」。`;
      return `${h.at(session.userId)} 已绑定网站账号「${r.name}」。${r.note || ''}`;
    }),
  );

  // ---------- 群里验证登录：登录码来自登录页，会话只发给拿码的那个浏览器 ----------
  ctx
    .command('longwo/登录 <登录码:string>', '用登录页上的登录码登录网站，没有账号会自动注册', { authority: 0 })
    .usage(
      [
        '先在网站登录页点「获取登录码」，5 分钟内发到群里。已有账号的也可以私聊发给 Bot。',
        '没有网站账号的，在群里发会自动注册，名字先用群昵称，登录后可以改。这一项要站长开启。',
        '用 QQ 邮箱验证码登录过网站的，会按 QQ 号认出原来的账号。',
        '只用过 Discord、X、QQ 互联等方式的认不出来，请先照原来的方式登录，在个人页获取绑定码来绑定，不然会多出一个新账号。',
        '管理员账号要站长单独开启后才能用，已停用的账号不能用。',
        '只发你自己在登录页拿到的码。替别人发码，对方就会登录你的账号。',
      ].join('\n'),
    )
    .example('登录 K7M2XQ9P')
    .action(
      reply(async ({ session }, code) => {
        if (!inGroup(session) && !session.isDirect) return '请在群里或私聊里发送登录码。';
        if (!code) return '用法：登录 登录码（在网站登录页获取）';
        const r = await api('POST', '/login', {
          platform: session.platform,
          uid: session.userId,
          code: String(code).trim(),
          register: Boolean(inGroup(session)), // 只有在指定的群里才能注册，私聊不行
          nickname: nickOf(session),
        });
        try {
          await session.bot.deleteMessage?.(session.channelId, session.messageId);
        } catch {}
        if (r.registered)
          return `${h.at(session.userId)} 已注册新账号「${r.name}」${r.verified ? '并通过成员认证' : ''}，回到登录页会自动进入。名字可以在个人页改，建议顺便设置密码。`;
        if (r.linked) return `${h.at(session.userId)} 认出了你原来的账号「${r.name}」，已绑定，回到登录页会自动进入。`;
        return `${h.at(session.userId)} 已确认登录「${r.name}」，回到登录页会自动进入。`;
      }),
    );

  // ---------- 存图：发图时带上「存图 名字 #标签」，或回复一张图再发 ----------
  ctx
    .command('longwo/存图 [名字:text]', '把图片存进网站相册（默认成员相册），名字后面可以加 #标签')
    .option('public', '-p 存进公开相册，要写在名字前面')
    .usage(
      [
        '发图时带上这条指令，或者回复一张图再发。一次存一张。用 QQ 邮箱登录过网站的会自动绑定，没有账号的会自动注册；只用过 Discord、X、QQ 互联登录的要先绑定。',
        '标签：在名字后面写 #标签，多个用空格隔开，可以不写。最多 10 个，每个最多 24 字。',
        '不写名字会存成「群里存的图」。名字和标签存好后都能在网站上改。',
      ].join('\n'),
    )
    .example('存图 团建合照 #猫魅 #幻化')
    .example('存图 -p 团建合照 #猫魅')
    .action(
      reply(async ({ session, options }, title) => {
        if (!inGroup(session)) return '请在群里使用存图。';
        const imgs = [...h.select(session.elements || [], 'img'), ...h.select(session.quote?.elements || [], 'img')];
        if (!imgs.length) return '没找到图片：发图时带上「存图 名字 #标签」，或者回复一张图再发「存图 名字 #标签」。';
        const src = imgs[0].attrs.src || imgs[0].attrs.url;
        const file = await ctx.http.file(src);
        const form = new FormData();
        form.append('platform', session.platform);
        form.append('uid', session.userId);
        form.append('nickname', nickOf(session));
        form.append('register', 'true');
        form.append('title', cleanCaption(title));
        form.append('visibility', options.public ? 'public' : 'members');
        form.append('image', new Blob([file.data], { type: file.type || file.mime || 'image/png' }), 'image');
        const r = await api('POST', '/photos', form);
        return `已存进${r.visibility === 'public' ? '公开' : '成员'}相册：《${r.title}》${r.tags?.length ? `\n${r.tags.map((t) => `#${t}`).join(' ')}` : ''}\n${r.url}${r.registered ? `\n已为你注册网站账号「${r.name}」，在登录页点「获取登录码」发到群里就能登录。` : ''}`;
      }),
    );

  // ---------- 升级：只认管理员频道；从 GitHub 拉新版，然后重启 Koishi 生效 ----------
  // 校验值来自网站，代码可以来自镜像：两边对得上才会装
  const updater = createUpdater({ dir: __dirname, getManifest: () => api('GET', '/release'), getText: (url) => ctx.http.get(url, { responseType: 'text', timeout: 5000 }) });
  let upgrading = false;
  ctx
    .command('longwo/升级', '把这个插件升级到 GitHub 上的最新版')
    .option('check', '-c 只看有没有新版，不升级')
    .usage(
      [
        '只在插件配置的管理员频道里有效。',
        '有新版就拉取，然后自动重启 Koishi，Bot 会离线几秒到几十秒，重启后在这里报告结果。配置不会变。',
        '只升级 Bot 插件，不会更新网站。',
      ].join('\n'),
    )
    .example('升级')
    .example('升级 -c')
    .action(
      reply(async ({ session, options }) => {
        if (!config.adminChannels?.includes(`${session.platform}:${session.channelId}`)) return '升级只能在管理员频道里用。';
        if (upgrading) return '正在升级，请稍等。';
        upgrading = true;
        try {
          const r = await updater.run({ checkOnly: options.check });
          if (options.check) {
            if (r.changed) return `有新版：v${r.from} → v${r.to}。发「升级」安装。`;
            return r.to === RUNNING ? `已经是最新版 v${RUNNING}。` : `v${r.to} 已经下载好，正在运行的还是 v${RUNNING}。发「升级」重启生效。`;
          }
          // 文件已是最新但还在跑旧版（比如手动 git pull 过），也重启一次
          if (!r.changed && r.to === RUNNING) return `已经是最新版 v${RUNNING}。`;
          logger.info('插件升级 v%s → v%s', RUNNING, r.to);
          const loader = ctx.get ? ctx.get('loader') : ctx.loader;
          if (typeof loader?.fullReload !== 'function' || typeof process.send !== 'function')
            return `已下载 v${r.to}，请手动重启 Koishi 生效。`;
          await session.send(`已下载 v${r.to}，正在重启 Koishi…`);
          save();
          // Koishi 重启、Bot 重新上线后，由它自己把这句话发回原来的频道
          loader.envData.message = {
            sid: session.sid,
            channelId: session.channelId,
            guildId: session.guildId,
            content: `longwo 插件已从 v${RUNNING} 升级到 v${r.to}。`,
          };
          loader.fullReload();
          return '';
        } catch (err) {
          if (err.expected) throw err;
          logger.warn('升级失败：%s', err.message);
          return '升级失败，原因写在 Koishi 日志里。';
        } finally {
          upgrading = false;
        }
      }),
    );

  // ---------- X 推文：不用发指令，群里出现链接就展开 ----------
  const tweets = createTweets({ h, api, logger, fmtTime });
  // 放在最前面并且不等结果，不影响其他指令和插件
  ctx.middleware((session, next) => {
    if (inGroup(session) && session.userId !== session.selfId)
      tweets.handle(session).catch((err) => logger.warn('解析推文失败：%s', err.message));
    return next();
  }, true);

  // ---------- 进群、退群 ----------
  ctx.on('guild-member-added', async (session) => {
    if (!config.welcome || !inGroup(session)) return;
    const site = config.endpoint.replace(/\/api\/bot\/?$/, '');
    // 开了自动注册时，新人直接发登录码就行，不用先注册再绑定
    const { features = {} } = await api('GET', '/ping').catch(() => ({}));
    if (features.login && features.register) {
      await session.send(`${h.at(session.userId)} 欢迎！打开 ${site} 的登录页，点「获取登录码」，把它给出的那句话发到群里，就会自动注册并登录。`);
      return;
    }
    await session.send(
      `${h.at(session.userId)} 欢迎！在 ${site} 登录后，到个人页点「获取绑定码」，然后在群里发「绑定 绑定码」，就能直接通过成员认证。`,
    );
  });

  ctx.on('guild-member-removed', async (session) => {
    if (!inGroup(session)) return;
    try {
      const r = await api('POST', '/whois', { platform: session.platform, uid: session.userId });
      if (r.linked) await toAdmins(`👋 「${r.name}」退出了群 ${session.guildId}。需要的话到网站后台处理成员权限。`);
    } catch (err) {
      if (err.status !== 403) logger.warn('退群查询失败：%s', err.message);
    }
  });
};
