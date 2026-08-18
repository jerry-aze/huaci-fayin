// content.js —— 划词 → 弹卡片 → 出释义 + 读音
//
// 整体流程：
//   1. 监听鼠标松开，拿到选中的文字
//   2. 判断是不是英文单词/短语，不是就忽略
//   3. 在选区旁边挂一个 Shadow DOM 卡片（隔离网页样式，防止被网站 CSS 搞乱）
//   4. 先查内置词表（离线、瞬时），查不到再试浏览器内置翻译
//   5. 发音用浏览器自带的 speechSynthesis，免费无限次

(() => {
  "use strict";

  const HOST_ID = "__sayit_host__";
  const GLOSSARY = window.__SAYIT_GLOSSARY || {};

  let host = null;      // 挂在页面上的容器
  let root = null;      // Shadow root
  let currentWord = ""; // 卡片当前显示的词

  // ───────────────────────── 判断选中的是不是可查的英文 ─────────────────────────

  function normalize(text) {
    return text.trim().replace(/\s+/g, " ");
  }

  function isLookupable(text) {
    if (!text) return false;
    if (text.length > 40) return false;                  // 太长的是句子，不是查词
    if (!/[a-zA-Z]/.test(text)) return false;            // 得有英文字母
    if (/[\u4e00-\u9fa5]/.test(text)) return false;      // 含中文就不处理（第一版只做英文）
    if (!/^[a-zA-Z][a-zA-Z\s'’.\-]*$/.test(text)) return false; // 只允许字母和常见连接符
    if (text.split(" ").length > 3) return false;        // 最多三个词
    return true;
  }

  // ───────────────────────── 发音 ─────────────────────────

  let cachedVoice = null;

  // 音色好听程度差别很大：Mac/Windows 自带的老式合成音机械感重，
  // Google 的联网音色和系统的"增强/高级"音色接近真人。按好听程度排优先级。
  const VOICE_PREFERENCE = [
    "Google US English",          // Chrome 自带，联网，最接近真人
    "Google UK English Female",
    "Microsoft Aria",             // Windows 自然音色
    "Microsoft Jenny",
    "Microsoft Guy",
    "Samantha",                   // macOS，装了增强版会自动用增强版
    "Ava",
    "Allison",
    "Evan",
    "Alex",
  ];

  function pickVoice() {
    if (cachedVoice) return cachedVoice;
    const voices = speechSynthesis.getVoices();
    if (!voices.length) return null;

    // 用户手动指定过就听用户的
    if (userVoiceName) {
      const chosen = voices.find(v => v.name === userVoiceName);
      if (chosen) { cachedVoice = chosen; return cachedVoice; }
    }

    const english = voices.filter(v => v.lang && v.lang.toLowerCase().startsWith("en"));
    if (!english.length) return null;

    // 按偏好表逐个找
    for (const want of VOICE_PREFERENCE) {
      const hit = english.find(v => v.name.includes(want));
      if (hit) { cachedVoice = hit; return cachedVoice; }
    }
    // 偏好表都没命中：优先"增强/高级"版本，再退到任意美式英语
    cachedVoice =
      english.find(v => /premium|enhanced|natural|neural/i.test(v.name)) ||
      english.find(v => v.lang === "en-US" && !v.localService) ||
      english.find(v => v.lang === "en-US") ||
      english[0] ||
      null;
    return cachedVoice;
  }

  // 用户在生词本里选过的音色（chrome.storage 里读，读到之前先用自动挑的）
  let userVoiceName = null;
  try {
    chrome.storage.local.get("voiceName", (res) => {
      if (res && res.voiceName) { userVoiceName = res.voiceName; cachedVoice = null; }
    });
    // 用户在生词本里换了音色，这边立刻跟着变，不用刷新页面
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.voiceName) {
        userVoiceName = changes.voiceName.newValue || null;
        cachedVoice = null;
      }
    });
  } catch (e) { /* 读不到就用默认 */ }

  // 有些浏览器首次调用 getVoices() 返回空，要等这个事件
  if (typeof speechSynthesis !== "undefined") {
    speechSynthesis.addEventListener("voiceschanged", () => { cachedVoice = null; pickVoice(); });
    pickVoice();
  }

  // onState 会被依次调用："loading"（已点击、还没出声）→ "playing" → "idle"
  // 联网音色首次加载可能要等一两秒，没有反馈用户会以为坏了，所以把状态透出去。
  function speak(text, rate, onState) {
    const report = typeof onState === "function" ? onState : () => {};
    if (!("speechSynthesis" in window)) { report("idle"); return; }
    speechSynthesis.cancel(); // 打断上一次，避免排队
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "en-US";
    u.rate = rate;
    const v = pickVoice();
    if (v) u.voice = v;

    let done = false;
    const finish = () => { if (done) return; done = true; report("idle"); };
    u.addEventListener("start", () => { if (!done) report("playing"); });
    u.addEventListener("end", finish);
    u.addEventListener("error", finish);

    report("loading");
    speechSynthesis.speak(u);

    // 兜底：万一 start/end 事件没触发（个别系统上会），别让按钮一直转
    setTimeout(finish, Math.max(4000, text.length * 220 / (rate || 1)));
  }

  // ───────────────────────── 查词 ─────────────────────────

  function lookupGlossary(word) {
    const key = word.toLowerCase().replace(/[.'’]/g, "");
    return GLOSSARY[key] || GLOSSARY[key.replace(/\s+/g, "-")] || null;
  }

  // 浏览器内置翻译（Chrome 138+ 的 Translator API）。
  // 这个 API 还比较新，不一定在所有环境可用，所以整段包在 try 里，失败就返回 null 走降级。
  let translatorPromise = null;

  async function getTranslator() {
    if (translatorPromise) return translatorPromise;
    translatorPromise = (async () => {
      try {
        const T = self.Translator;
        if (!T || typeof T.create !== "function") return null;
        if (typeof T.availability === "function") {
          const status = await T.availability({ sourceLanguage: "en", targetLanguage: "zh" });
          if (status === "unavailable") return null;
        }
        return await T.create({ sourceLanguage: "en", targetLanguage: "zh" });
      } catch (err) {
        console.debug("[划词发音] 内置翻译不可用：", err);
        return null;
      }
    })();
    return translatorPromise;
  }

  // Translator API 偶尔会挂起（既不成功也不报错），实测遇到过。
  // 给它设个超时兜底，避免卡片永远停在"正在翻译…"。
  function withTimeout(promise, ms) {
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), ms);
      promise.then(
        val => { clearTimeout(timer); resolve(val); },
        () => { clearTimeout(timer); resolve(null); }
      );
    });
  }

  async function translate(text) {
    try {
      const t = await withTimeout(getTranslator(), 4000);
      if (!t) return null;
      const out = await withTimeout(t.translate(text), 4000);
      return out && out.trim() ? out.trim() : null;
    } catch (err) {
      console.debug("[划词发音] 翻译失败：", err);
      return null;
    }
  }

  // ───────────────────────── 卡片样式 ─────────────────────────
  // 放在 Shadow DOM 里，网页自己的 CSS 影响不到它。

  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; margin: 0; padding: 0; }

    .card {
      position: fixed;
      z-index: 2147483647;
      width: 288px;
      background: #FBFAF7;
      border: 1px solid #DDD8CE;
      border-radius: 10px;
      box-shadow: 0 8px 28px rgba(28, 32, 41, .16), 0 2px 6px rgba(28, 32, 41, .08);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
                   "Microsoft YaHei", sans-serif;
      color: #1C2029;
      overflow: hidden;
      animation: pop .12s ease-out;
    }
    @keyframes pop { from { opacity: 0; transform: translateY(-4px); } }
    @media (prefers-reduced-motion: reduce) { .card { animation: none; } }

    .head {
      display: flex; align-items: baseline; gap: 8px;
      padding: 12px 14px 8px;
    }
    .word {
      font-size: 17px; font-weight: 650; letter-spacing: -.01em;
      word-break: break-word; flex: 1;
    }
    .close {
      all: unset; cursor: pointer; font-size: 15px; line-height: 1;
      color: #9A9384; padding: 2px 4px; border-radius: 4px; flex-shrink: 0;
    }
    .close:hover { color: #1C2029; background: #EFEBE2; }
    .close:focus-visible { outline: 2px solid #C2410C; outline-offset: 1px; }

    .ipa {
      padding: 0 14px 10px;
      font-family: "SF Mono", "Cascadia Mono", Consolas, monospace;
      font-size: 13px; color: #6B6455; letter-spacing: .01em;
    }

    /* 音节条：这是整个产品的招牌区域，重音音节被抬高并高亮 */
    .syllables {
      display: flex; align-items: flex-end; gap: 3px; flex-wrap: wrap;
      padding: 0 14px 12px;
    }
    .syl {
      font-family: "SF Mono", "Cascadia Mono", Consolas, monospace;
      font-size: 12.5px; padding: 3px 6px; border-radius: 4px;
      background: #EFEBE2; color: #6B6455;
    }
    .syl.stressed {
      background: #C2410C; color: #FFF; font-weight: 700;
      transform: translateY(-3px);
      box-shadow: 0 2px 0 rgba(194, 65, 12, .25);
    }
    .sep { color: #C9C2B4; font-size: 11px; padding-bottom: 4px; }

    .controls { display: flex; gap: 6px; padding: 0 14px 12px; }
    .btn {
      all: unset; cursor: pointer;
      font: inherit; font-size: 12.5px; font-weight: 550;
      padding: 6px 11px; border-radius: 6px;
      background: #1C2029; color: #FBFAF7;
      display: inline-flex; align-items: center; gap: 5px;
    }
    .btn.ghost { background: #EFEBE2; color: #4A4536; }
    .btn:hover { opacity: .88; }
    .btn:active { transform: translateY(1px); }
    .btn:focus-visible { outline: 2px solid #C2410C; outline-offset: 2px; }

    .divider { height: 1px; background: #E7E2D8; margin: 0 14px; }

    .meaning {
      padding: 11px 14px 12px;
      font-size: 14px; line-height: 1.55; color: #2E3340;
    }
    .meaning.muted { color: #8B8474; font-size: 13px; }

    .tip {
      margin: 0 14px 12px;
      padding: 8px 10px;
      background: #FDF3E7; border-left: 2px solid #C2410C; border-radius: 0 5px 5px 0;
      font-size: 12.5px; line-height: 1.5; color: #7A4218;
    }

    .btn[disabled] { cursor: default; opacity: .9; }
    .btn .spin {
      display: inline-block; width: 11px; height: 11px; margin-right: 6px;
      vertical-align: -1px; border-radius: 50%;
      border: 2px solid currentColor; border-top-color: transparent;
      opacity: .75; animation: hf-spin .6s linear infinite;
    }
    @keyframes hf-spin { to { transform: rotate(360deg); } }

    .btn .wave {
      display: inline-flex; align-items: flex-end; gap: 2px;
      height: 11px; margin-right: 6px; vertical-align: -1px;
    }
    .btn .wave i {
      display: block; width: 2px; height: 4px; border-radius: 1px;
      background: currentColor; animation: hf-wave .7s ease-in-out infinite;
    }
    .btn .wave i:nth-child(2) { animation-delay: .15s; }
    .btn .wave i:nth-child(3) { animation-delay: .3s; }
    @keyframes hf-wave { 0%, 100% { height: 4px; } 50% { height: 11px; } }

    /* 系统开了「减弱动态效果」就停掉动画，只保留文字变化 */
    @media (prefers-reduced-motion: reduce) {
      .btn .spin, .btn .wave i { animation: none; }
    }

    .outside {
      margin: 0 14px 12px;
      font-size: 11.5px; line-height: 1.5; color: #9A9384;
    }

    .foot {
      display: flex; align-items: center; justify-content: space-between;
      padding: 9px 14px; background: #F4F1EA; border-top: 1px solid #E7E2D8;
    }
    .save {
      all: unset; cursor: pointer; font-size: 12.5px; font-weight: 550; color: #C2410C;
      padding: 3px 5px; border-radius: 4px;
    }
    .save:hover { background: #F0E4D6; }
    .save:focus-visible { outline: 2px solid #C2410C; outline-offset: 1px; }
    .save[disabled] { color: #9A9384; cursor: default; }
    .save[disabled]:hover { background: none; }
    .src { font-size: 11px; color: #9A9384; }
  `;

  // ───────────────────────── 卡片渲染 ─────────────────────────

  function ensureHost() {
    if (host && document.documentElement.contains(host)) return;
    host = document.createElement("div");
    host.id = HOST_ID;
    root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = STYLE;
    root.appendChild(style);
    document.documentElement.appendChild(host);
  }

  function hideCard() {
    if (root) {
      const c = root.querySelector(".card");
      if (c) c.remove();
    }
    currentWord = "";
    if ("speechSynthesis" in window) speechSynthesis.cancel();
  }

  function buildSyllables(entry) {
    if (!entry || !Array.isArray(entry.syl) || entry.syl.length === 0) return null;
    const wrap = document.createElement("div");
    wrap.className = "syllables";
    entry.syl.forEach((s, i) => {
      if (i > 0) {
        const sep = document.createElement("span");
        sep.className = "sep";
        sep.textContent = "·";
        wrap.appendChild(sep);
      }
      const el = document.createElement("span");
      el.className = "syl" + (i === entry.stress ? " stressed" : "");
      el.textContent = s;
      wrap.appendChild(el);
    });
    return wrap;
  }

  function showCard(word, rect) {
    ensureHost();
    hideCard();
    currentWord = word;

    const entry = lookupGlossary(word);
    const sayText = (entry && entry.say) || word;

    const card = document.createElement("div");
    card.className = "card";

    // 标题行
    const head = document.createElement("div");
    head.className = "head";
    const w = document.createElement("div");
    w.className = "word";
    w.textContent = word;
    const close = document.createElement("button");
    close.className = "close";
    close.textContent = "✕";
    close.title = "关闭";
    close.addEventListener("click", hideCard);
    head.append(w, close);
    card.appendChild(head);

    // 音标
    if (entry && entry.ipa) {
      const ipa = document.createElement("div");
      ipa.className = "ipa";
      ipa.textContent = entry.ipa;
      card.appendChild(ipa);
    }

    // 音节条（招牌区域）
    const syl = buildSyllables(entry);
    if (syl) card.appendChild(syl);

    // 发音按钮
    const controls = document.createElement("div");
    controls.className = "controls";
    const normal = document.createElement("button");
    normal.className = "btn";
    normal.textContent = "▶ 常速";
    const slow = document.createElement("button");
    slow.className = "btn ghost";
    slow.textContent = "▶ 慢速";

    // 两个按钮共用一套状态显示：转圈 → 声波跳动 → 复原
    function bindSpeak(btn, label, rate) {
      const apply = (state) => {
        btn.classList.toggle("loading", state === "loading");
        btn.classList.toggle("playing", state === "playing");
        btn.disabled = state !== "idle";
        if (state === "loading") btn.innerHTML = '<span class="spin"></span>准备中';
        else if (state === "playing") btn.innerHTML = '<span class="wave"><i></i><i></i><i></i></span>' + label;
        else btn.textContent = "▶ " + label;
      };
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        // 点一个就把另一个也复位，避免两个按钮同时显示在播
        [normal, slow].forEach(b => { if (b !== btn) b.dispatchEvent(new CustomEvent("reset-speak")); });
        speak(sayText, rate, apply);
      });
      btn.addEventListener("reset-speak", () => apply("idle"));
      apply("idle");
    }
    bindSpeak(normal, "常速", 1);
    bindSpeak(slow, "慢速", 0.55);

    controls.append(normal, slow);
    card.appendChild(controls);

    // 释义区
    const divider = document.createElement("div");
    divider.className = "divider";
    card.appendChild(divider);

    const meaning = document.createElement("div");
    meaning.className = "meaning";
    card.appendChild(meaning);

    let sourceLabel = "";
    if (entry && entry.zh) {
      meaning.textContent = entry.zh;
      sourceLabel = "内置术语表";
    } else {
      meaning.className = "meaning muted";
      meaning.textContent = "正在翻译…";
      sourceLabel = "";
    }

    // 读音提醒
    if (entry && entry.tip) {
      const tip = document.createElement("div");
      tip.className = "tip";
      tip.textContent = entry.tip;
      card.appendChild(tip);
    }

    // 词表外的词没有音标，明说边界，别让用户以为是坏了
    let outsideNote = null;
    if (!entry || !entry.ipa) {
      outsideNote = document.createElement("div");
      outsideNote.className = "outside";
      outsideNote.textContent = "该词不在术语表内，暂无音标，可点上方按钮听读音。";
      card.appendChild(outsideNote);
    }

    // 底部：存生词本 + 来源
    const foot = document.createElement("div");
    foot.className = "foot";
    const save = document.createElement("button");
    save.className = "save";
    save.textContent = "＋ 存入生词本";
    const src = document.createElement("span");
    src.className = "src";
    src.textContent = sourceLabel;
    foot.append(save, src);
    card.appendChild(foot);

    root.appendChild(card);
    position(card, rect);

    // 词表里没有的词，异步补翻译
    if (!entry || !entry.zh) {
      translate(word).then(zh => {
        if (currentWord !== word) return; // 用户已经查别的词了
        if (zh) {
          meaning.className = "meaning";
          meaning.textContent = zh;
          src.textContent = "浏览器内置翻译";
        } else {
          meaning.className = "meaning muted";
          meaning.textContent = "没查到释义，但读音可以直接听。";
          src.textContent = "";
        }
      });
    }

    // 存生词本
    save.addEventListener("click", async () => {
      await saveWord({
        word,
        say: sayText,
        ipa: entry ? entry.ipa : "",
        syl: entry ? entry.syl : null,
        stress: entry ? entry.stress : -1,
        zh: meaning.textContent && !meaning.classList.contains("muted") ? meaning.textContent : "",
        tip: entry ? entry.tip || "" : "",
        addedAt: Date.now()
      });
      save.textContent = "✓ 已存入";
      save.disabled = true;
    });
  }

  // 卡片定位：默认贴在选区下方，放不下就翻到上方；左右不越界
  function position(card, rect) {
    const GAP = 8;
    const cw = 288;
    const ch = card.offsetHeight || 200;

    let left = rect.left + rect.width / 2 - cw / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - cw - 8));

    let top = rect.bottom + GAP;
    if (top + ch > window.innerHeight - 8) {
      top = rect.top - ch - GAP;          // 翻到上方
      if (top < 8) top = window.innerHeight - ch - 8; // 上下都放不下就贴底
    }
    top = Math.max(8, top);

    card.style.left = left + "px";
    card.style.top = top + "px";
  }

  // ───────────────────────── 生词本存储 ─────────────────────────

  async function saveWord(item) {
    try {
      const { wordbook = [] } = await chrome.storage.local.get("wordbook");
      const idx = wordbook.findIndex(x => x.word.toLowerCase() === item.word.toLowerCase());
      if (idx >= 0) wordbook[idx] = item;
      else wordbook.unshift(item);
      await chrome.storage.local.set({ wordbook: wordbook.slice(0, 500) });
    } catch (err) {
      console.debug("[划词发音] 存生词本失败：", err);
    }
  }

  // ───────────────────────── 事件绑定 ─────────────────────────

  function insideCard(event) {
    const path = event.composedPath ? event.composedPath() : [];
    return path.some(n => n === host);
  }

  document.addEventListener("mouseup", (event) => {
    if (insideCard(event)) return; // 点卡片自己不重新触发

    // 等一拍，让浏览器把选区更新完
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) { hideCard(); return; }

      const text = normalize(sel.toString());
      if (!isLookupable(text)) { hideCard(); return; }

      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) { hideCard(); return; }

      showCard(text, rect);
    }, 10);
  }, true);

  document.addEventListener("mousedown", (event) => {
    if (!insideCard(event)) hideCard();
  }, true);

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hideCard();
  }, true);

  window.addEventListener("scroll", hideCard, { passive: true, capture: true });
  window.addEventListener("resize", hideCard, { passive: true });
})();
