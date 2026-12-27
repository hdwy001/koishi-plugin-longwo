'use strict';
// 识别群里的 X（Twitter）推文链接，把推文做成一条合并转发消息。
// 本机打不开 X 也没关系：文字和图片都由 longwo.me 代取。
const LINK =
  /(?<![\w.-])(?:(?:www|mobile|m)\.)?(?:x|twitter|fxtwitter|vxtwitter|fixupx|fixvx)\.com\/(?:i\/web|i|\w{1,20})\/status(?:es)?\/(\d{2,20})(?!\d)/gi;
const REPEAT_MS = 10 * 60 * 1000;
const MAX_LINKS = 3;

// h.image 需要图片类型；网站只会给这四种
function mimeOf(data) {
  const b = Buffer.from(data).subarray(0, 12);
  if (b[0] === 0x89) return 'image/png';
  if (b.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  if (b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return 'image/jpeg';
}

exports.findTweets = (content) => {
  // 分享卡片里的网址写成 https:\/\/x.com\/…
  const text = String(content || '').replace(/\\+\//g, '/');
  return [...new Set([...text.matchAll(LINK)].map((m) => m[1]))].slice(0, MAX_LINKS);
};

exports.createTweets = ({ h, api, logger, fmtTime, now = Date.now }) => {
  const sent = new Map(); // 群:推文 → 时间，同一个群 10 分钟内不重复发

  const who = (a) => [a.name, a.handle && `@${a.handle}`].filter(Boolean).join(' ');

  async function build(t) {
    const images = await Promise.all(
      t.images.map((_, i) =>
        api('GET', `/tweets/${t.id}/image/${i}`, null, { responseType: 'arraybuffer' }).catch((err) => {
          logger.warn('推文图片没取到：%s', err.message);
          return null;
        }),
      ),
    );
    const node = (...children) => h('message', children);
    const nodes = [node(h.text([who(t.author), t.created_at && fmtTime(t.created_at), t.text && `\n${t.text}`].filter(Boolean).join('\n')))];
    images.forEach((data, i) => {
      const { kind } = t.images[i];
      const mime = data && mimeOf(data);
      if (!data) nodes.push(node(h.text('（有一张图没取到，请看原推）')));
      else if (kind === 'video') nodes.push(node(h.image(data, mime), h.text('🎬 这是视频封面，视频请看原推')));
      else nodes.push(node(h.image(data, mime)));
    });
    if (t.more_images) nodes.push(node(h.text(`还有 ${t.more_images} 张图，请看原推`)));
    if (t.quote) nodes.push(node(h.text(`引用了 ${who(t.quote)}：\n${t.quote.text}`)));
    nodes.push(node(h.text(t.url)));
    return h('message', { forward: true }, [h('author', { name: t.author.name || t.author.handle }), ...nodes]);
  }

  async function show(session, id) {
    const key = `${session.platform}:${session.guildId}:${id}`;
    for (const [k, at] of sent) if (now() - at >= REPEAT_MS) sent.delete(k);
    if (sent.has(key)) return;
    sent.set(key, now());
    try {
      const t = await api('GET', `/tweets/${id}`);
      if (t.sensitive) {
        await session.send(h.text(`这条推文可能含敏感内容，没有展开：${t.url}`));
        return;
      }
      const message = await build(t);
      try {
        await session.send(message);
      } catch (err) {
        logger.warn('合并转发发送失败，改发文字：%s', err.message);
        await session.send(h.text(`${who(t.author)}：\n${t.text.slice(0, 500)}\n${t.url}`));
      }
    } catch (err) {
      sent.delete(key); // 失败的可以马上再试
      if (err.status === 403) return; // 网站没开这个功能，不在群里出声
      logger.warn('解析推文失败：%s', err.message);
      if (err.status) await session.send(h.text(err.message)).catch(() => {});
    }
  }

  return {
    async handle(session) {
      for (const id of exports.findTweets(h.unescape(session.content || ''))) await show(session, id);
    },
  };
};
