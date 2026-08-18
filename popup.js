// popup.js —— 生词本：列出存过的词，能重听、能删、能导出

const listEl = document.getElementById("list");
const countEl = document.getElementById("count");

let cachedVoice = null;

function pickVoice() {
  if (cachedVoice) return cachedVoice;
  const voices = speechSynthesis.getVoices();
  if (!voices.length) return null;
  cachedVoice =
    voices.find(v => v.lang === "en-US" && v.localService) ||
    voices.find(v => v.lang === "en-US") ||
    voices.find(v => v.lang && v.lang.startsWith("en")) ||
    null;
  return cachedVoice;
}
speechSynthesis.addEventListener("voiceschanged", () => { cachedVoice = null; pickVoice(); });
pickVoice();

function speak(text, rate) {
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-US";
  u.rate = rate;
  const v = pickVoice();
  if (v) u.voice = v;
  speechSynthesis.speak(u);
}

async function getBook() {
  const { wordbook = [] } = await chrome.storage.local.get("wordbook");
  return wordbook;
}

async function setBook(book) {
  await chrome.storage.local.set({ wordbook: book });
}

function renderEmpty() {
  listEl.innerHTML = "";
  const box = document.createElement("div");
  box.className = "empty";
  const h = document.createElement("h2");
  h.textContent = "还没有存词";
  const p = document.createElement("p");
  p.textContent = "在任意网页上选中一个英文单词，卡片里点「存入生词本」，词就会出现在这里。";
  box.append(h, p);
  listEl.appendChild(box);
}

function buildSyllables(item) {
  if (!Array.isArray(item.syl) || item.syl.length === 0) return null;
  const wrap = document.createElement("div");
  wrap.className = "syllables";
  item.syl.forEach((s, i) => {
    if (i > 0) {
      const sep = document.createElement("span");
      sep.className = "sep";
      sep.textContent = "·";
      wrap.appendChild(sep);
    }
    const el = document.createElement("span");
    el.className = "syl" + (i === item.stress ? " stressed" : "");
    el.textContent = s;
    wrap.appendChild(el);
  });
  return wrap;
}

async function render() {
  const book = await getBook();
  countEl.textContent = book.length ? `　${book.length} 个词` : "";

  if (!book.length) { renderEmpty(); return; }

  listEl.innerHTML = "";
  book.forEach((item, index) => {
    const card = document.createElement("div");
    card.className = "item";

    const row = document.createElement("div");
    row.className = "row";
    const word = document.createElement("div");
    word.className = "word";
    word.textContent = item.word;
    const del = document.createElement("button");
    del.className = "del";
    del.textContent = "✕";
    del.title = "从生词本移除";
    del.addEventListener("click", async () => {
      const current = await getBook();
      current.splice(index, 1);
      await setBook(current);
      render();
    });
    row.append(word, del);
    card.appendChild(row);

    if (item.ipa) {
      const ipa = document.createElement("div");
      ipa.className = "ipa";
      ipa.textContent = item.ipa;
      card.appendChild(ipa);
    }

    const syl = buildSyllables(item);
    if (syl) card.appendChild(syl);

    if (item.zh) {
      const zh = document.createElement("div");
      zh.className = "zh";
      zh.textContent = item.zh;
      card.appendChild(zh);
    }

    const plays = document.createElement("div");
    plays.className = "plays";
    const normal = document.createElement("button");
    normal.className = "play";
    normal.textContent = "▶ 常速";
    normal.addEventListener("click", () => speak(item.say || item.word, 1));
    const slow = document.createElement("button");
    slow.className = "play ghost";
    slow.textContent = "▶ 慢速";
    slow.addEventListener("click", () => speak(item.say || item.word, 0.55));
    plays.append(normal, slow);
    card.appendChild(plays);

    listEl.appendChild(card);
  });
}

document.getElementById("export").addEventListener("click", async () => {
  const book = await getBook();
  if (!book.length) return;
  const lines = ["单词,音标,音节,释义,读音提醒"];
  book.forEach(i => {
    const cell = v => `"${String(v || "").replace(/"/g, '""')}"`;
    lines.push([
      cell(i.word),
      cell(i.ipa),
      cell(Array.isArray(i.syl) ? i.syl.join("-") : ""),
      cell(i.zh),
      cell(i.tip)
    ].join(","));
  });
  // 加 BOM，Excel 打开中文才不会乱码
  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "生词本.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

document.getElementById("clear").addEventListener("click", async () => {
  const book = await getBook();
  if (!book.length) return;
  if (confirm(`确定清空生词本里的 ${book.length} 个词？这一步不能撤销。`)) {
    await setBook([]);
    render();
  }
});

render();

// ───────────────────────── 发音音色选择 ─────────────────────────
// 音色由操作系统提供，各人电脑装的不一样，所以让用户自己挑一个最顺耳的。
// 选定后存进 chrome.storage，划词卡片那边会读同一个值。

(function initVoicePicker() {
  const sel = document.getElementById("voice");
  const tryBtn = document.getElementById("tryvoice");
  const hint = document.getElementById("voicehint");
  if (!sel) return;

  // 好听程度排序用的关键词，越靠前越优先推荐
  const PREFERRED = [
    "Google US English", "Google UK English Female",
    "Microsoft Aria", "Microsoft Jenny", "Microsoft Guy",
    "Samantha", "Ava", "Allison", "Evan", "Alex",
  ];

  function score(v) {
    const i = PREFERRED.findIndex(p => v.name.includes(p));
    if (i >= 0) return i;
    if (/premium|enhanced|natural|neural/i.test(v.name)) return 50;
    if (!v.localService) return 60;
    return 100;
  }

  function englishVoices() {
    return speechSynthesis.getVoices()
      .filter(v => v.lang && v.lang.toLowerCase().startsWith("en"))
      .sort((a, b) => score(a) - score(b));
  }

  function label(v) {
    const tags = [];
    if (/premium|enhanced|natural|neural/i.test(v.name)) tags.push("高音质");
    if (!v.localService) tags.push("联网");
    return v.name + " (" + v.lang + ")" + (tags.length ? " · " + tags.join("/") : "");
  }

  function fill() {
    const voices = englishVoices();
    if (!voices.length) { sel.innerHTML = '<option>未找到英语音色</option>'; return; }

    chrome.storage.local.get("voiceName", (res) => {
      const saved = res && res.voiceName;
      sel.innerHTML = "";
      voices.forEach((v, idx) => {
        const o = document.createElement("option");
        o.value = v.name;
        o.textContent = (idx === 0 && !saved ? "★ " : "") + label(v);
        if (saved === v.name) o.selected = true;
        sel.appendChild(o);
      });
      if (!saved) sel.selectedIndex = 0;

      const cur = voices.find(v => v.name === (saved || voices[0].name));
      hint.textContent = cur && cur.localService
        ? "当前音色离线可用。觉得机械？去系统设置里装「增强版」英语语音包，装完重启浏览器即可在此选择。"
        : "当前音色需要联网，音质更接近真人。断网时会自动改用电脑本地音色。";
    });
  }

  // 首次可能拿不到音色列表，等系统加载完再填一次
  fill();
  speechSynthesis.addEventListener("voiceschanged", fill);

  sel.addEventListener("change", () => {
    chrome.storage.local.set({ voiceName: sel.value }, fill);
    speak(sel.value, "This is how it sounds.");
  });

  tryBtn.addEventListener("click", () => speak(sel.value, "Cache. Niche. Paradigm."));

  function speak(voiceName, text) {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "en-US";
    const v = speechSynthesis.getVoices().find(x => x.name === voiceName);
    if (v) u.voice = v;
    speechSynthesis.speak(u);
  }
})();
