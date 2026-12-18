'use strict';
/* 「给会话起标题」这类**辅助请求**的识别与本地应答。
 *
 * 背景（2026-10-19）：用户报「每次都新建俩个对话」。真凶是客户端在每个新会话里，
 * 除了正题还会额外发一条（走 /v1/responses **或** /v1/chat/completions，看 wire_api）：
 *   【当前请求】[用户] Generate the session title from this JSON array of human messages:
 *                  [{"seq":9,"text":"检查目前的进度"}]
 * 它和正题的首条 user 消息不同 → 按「首条 user 指纹」派生的 conversation id 也不同
 * → 各建一个网页版对话（其中一个 9 秒后就被弃用，永远躺在侧栏）。
 * 更浪费的是：驱动把它当成"新对话"，还会把整段历史当 handoff 附件传一遍。
 *
 * 标题请求是**自包含**的（JSON 里就是人类消息原文），本地直接生成标题即可：
 * 不派生 conversation、不碰驱动、不建网页版对话。
 *
 * ⚠️ 安全阀：拿不到可信标题就返回 null → 调用方回退成正常请求。
 * 宁可多建一个对话，也绝不能把一条真实对话吞成「未命名会话」。
 */

const TITLE_PROMPT_MARKER = /Generate the session title from this JSON array of human messages/i;

/* content 既可能是字符串，也可能是 [{type:'text',text:'…'}] / [{type:'input_text',…}] */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => {
      if (!c) return '';
      if (typeof c === 'string') return c;
      if (typeof c.text === 'string') return c.text;
      if (typeof c.content === 'string') return c.content;
      return '';
    }).filter(Boolean).join('\n');
  }
  return '';
}

function detectTitleRequest(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let text = '';
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] && list[i].role === 'user') { text = textOf(list[i].content); break; }
  }
  if (!text || !TITLE_PROMPT_MARKER.test(text)) return null;
  /* 从 marker 之后的第一个 '[' 开始做括号配平扫描取出那个 JSON 数组。
   * 不能用 /\[[\s\S]*\]/：数组后面常常还跟着【语言要求】之类的尾巴。 */
  const markerAt = text.search(TITLE_PROMPT_MARKER);
  const start = text.indexOf('[', markerAt);
  let title = '';
  if (start >= 0) {
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === '[') depth++;
      else if (text[i] === ']') {
        depth--;
        if (!depth) {
          try {
            const arr = JSON.parse(text.slice(start, i + 1));
            if (Array.isArray(arr)) {
              /* 取**最早那条**人类消息当标题（标题该反映会话开头） */
              const first = arr.find((x) => x && typeof x.text === 'string' && x.text.trim());
              title = first ? first.text : '';
            }
          } catch { /* 解析失败 → 下面按"不可信"处理 */ }
          break;
        }
      }
    }
  }
  if (!title.trim()) return null;
  return { title: cleanSessionTitle(title), promptChars: text.length };
}

function cleanSessionTitle(raw) {
  let s = String(raw || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>\[\]]/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  /* 标题是给人看的：按字符数截断（中文 24 字≈一屏侧栏宽度），去掉结尾标点 */
  if (s.length > 24) s = s.slice(0, 24).trim();
  s = s.replace(/[，,。.；;：:、\s]+$/, '');
  if (!s) s = '未命名会话';
  return s;
}

module.exports = { detectTitleRequest, cleanSessionTitle, textOf, TITLE_PROMPT_MARKER };
