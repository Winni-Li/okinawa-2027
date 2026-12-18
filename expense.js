/* 沖繩 2027 記帳：Google 試算表同步版
   資料流：家人手機 → GitHub Pages 靜態網頁 → Google Apps Script → Google 試算表
   每 8 秒自動向 Apps Script 抓最新資料，所以全家看到同一本帳。
   config.js 沒填 APPS_SCRIPT_URL 時，自動切換成本機試用模式（localStorage）。 */
(function () {
  "use strict";
  var CFG = window.OKINAWA_CONFIG || {};
  var MEMBERS = CFG.MEMBERS || ["我", "爸爸", "媽媽", "家人4", "家人5"];
  var API = (CFG.APPS_SCRIPT_URL || "").trim();
  var CATS = ["餐飲", "交通", "住宿", "門票", "購物", "伴手禮", "其他"];
  var LS_KEY = "oki2027:expenses-local";
  var LS_CODE = "oki2027:trip-code";
  var LS_RATE = "oki2027:rate-cache";
  var LS_PAYER = "oki2027:default-payer";
  var LS_FAV = "oki2027:cat-favorites";

  var $ = function (s, el) { return (el || document).querySelector(s); };
  var $$ = function (s, el) { return Array.prototype.slice.call((el || document).querySelectorAll(s)); };
  var esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  var fmt = function (n) { return Math.round(n).toLocaleString("zh-TW"); };
  var uid = function () {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
  };
  var localDate = function (d) {
    d = d || new Date();
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  };


  function normalizeDate(d) {
    var m = String(d || "").match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    if (m) return m[1] + "-" + ("0" + m[2]).slice(-2) + "-" + ("0" + m[3]).slice(-2);
    var dt = new Date(d);
    if (!isNaN(dt)) {
      return dt.getFullYear() + "-" + ("0" + (dt.getMonth() + 1)).slice(-2) +
             "-" + ("0" + dt.getDate()).slice(-2);
    }
    return String(d || "");
  }


  function getFavs() {
    try { return JSON.parse(localStorage.getItem(LS_FAV) || "[]"); }
    catch (e) { return []; }
  }
  function isFav(id) { return getFavs().indexOf(id) >= 0; }
  function toggleFav(id) {
    var favs = getFavs(), i = favs.indexOf(id);
    if (i >= 0) favs.splice(i, 1); else favs.push(id);
    localStorage.setItem(LS_FAV, JSON.stringify(favs));
  }

  var root = $("#expensesApp");
  if (!root) return;

  var state = {
    items: [],
    rate: CFG.DEFAULT_RATE || 0.2041,
    rateDate: "",
    editingId: null,
    cat: "餐飲",
    currency: "JPY",
    participants: MEMBERS.slice(),
    code: localStorage.getItem(LS_CODE) || "",
    lastSync: null,
    syncing: false,
    pending: 0
  };

  /* ---------- 畫面骨架 ---------- */
  root.innerHTML =
    '<div class="exp-summary">' +
      '<div class="exp-total coral"><div class="lbl">總花費（換算台幣）</div><div class="num" id="expTotalTwd">NT$0</div></div>' +
      '<div class="exp-total water"><div class="lbl">日圓花費</div><div class="num" id="expTotalJpy">¥0</div></div>' +
    "</div>" +
    '<div class="exp-meta">' +
      '<span id="expRateInfo">匯率載入中…</span>' +
      '<span class="exp-status warn" id="expStatus">載入中</span>' +
      '<span id="expSyncTime"></span>' +
    "</div>" +
    (API ? '' : '<div class="note"><b>本機試用模式</b>：config.js 還沒填試算表網址，資料只存在這台裝置。</div>') +
    '<div class="exp-actions">' +
      '<button type="button" class="exp-btn" id="expAddBtn">＋ 新增花費</button>' +
      '<button type="button" class="exp-btn" id="expVoiceBtn" style="background:var(--water)">🎤 語音記帳</button>' +
      '<button type="button" class="exp-btn small ghost" id="expRefresh">重新整理</button>' +
      '<button type="button" class="exp-btn small ghost" id="expCsv">匯出 CSV</button>' +
      '<button type="button" class="exp-btn small ghost" id="expCopySettle">複製分帳結果</button>' +
    "</div>" +
    '<form class="exp-form" id="expForm" hidden>' +
      '<div class="exp-grid">' +
        '<label class="exp-field"><span>日期</span><input type="date" id="fDate" required></label>' +
        '<label class="exp-field"><span>項目</span><input type="text" id="fTitle" placeholder="例：牧志市場午餐" required></label>' +
        '<label class="exp-field"><span>金額</span><input type="number" id="fAmount" min="0" step="any" inputmode="decimal" placeholder="0" required></label>' +
        '<label class="exp-field"><span>幣別</span><select id="fCurrency"><option value="JPY">日圓 ¥</option><option value="TWD">台幣 NT$</option></select></label>' +
        '<label class="exp-field"><span>誰付的</span><select id="fPayer"></select></label>' +
        '<label class="exp-field"><span>匯率（1 日圓 = 台幣）</span><input type="number" id="fRate" min="0" step="0.0001" inputmode="decimal"></label>' +
      "</div>" +
      '<div class="exp-field" style="margin-top:10px"><span>分類</span><div class="exp-chips" id="fCats"></div></div>' +
      '<div class="exp-field" style="margin-top:10px"><span>分給誰（點選切換）</span><div class="exp-chips" id="fParts"></div></div>' +
      '<label class="exp-field" style="display:block;margin-top:10px"><span>備註（可空）</span><input type="text" id="fNote" placeholder="例：刷玉山熊本熊卡"></label>' +
      '<div class="exp-actions">' +
        '<button type="submit" class="exp-btn" id="fSubmit">存起來</button>' +
        '<button type="button" class="exp-btn small ghost" id="fCancel">取消</button>' +
      "</div>" +
    "</form>" +
    '<div id="expList"></div>' +
    '<h3 class="group-title g">每人小計與分帳</h3>' +
    '<div id="expPeople"></div>' +
    '<ul class="exp-settle" id="expSettle"></ul>';

  var els = {
    totalTwd: $("#expTotalTwd"), totalJpy: $("#expTotalJpy"),
    rateInfo: $("#expRateInfo"), status: $("#expStatus"), syncTime: $("#expSyncTime"),
    form: $("#expForm"), list: $("#expList"), people: $("#expPeople"), settle: $("#expSettle"),
    fDate: $("#fDate"), fTitle: $("#fTitle"), fAmount: $("#fAmount"),
    fCurrency: $("#fCurrency"), fPayer: $("#fPayer"), fRate: $("#fRate"),
    fCats: $("#fCats"), fParts: $("#fParts"), fNote: $("#fNote"), fSubmit: $("#fSubmit")
  };

  els.fPayer.innerHTML = MEMBERS.map(function (m) {
    return '<option value="' + esc(m) + '">' + esc(m) + "</option>";
  }).join("");

  function renderChips() {
    els.fCats.innerHTML = CATS.map(function (c) {
      return '<button type="button" class="exp-chip cat" data-cat="' + esc(c) +
        '" aria-pressed="' + (state.cat === c) + '">' + esc(c) + "</button>";
    }).join("");
    els.fParts.innerHTML = MEMBERS.map(function (m) {
      var on = state.participants.indexOf(m) >= 0;
      return '<button type="button" class="exp-chip" data-part="' + esc(m) +
        '" aria-pressed="' + on + '">' + esc(m) + "</button>";
    }).join("");
  }
  els.fCats.addEventListener("click", function (e) {
    var b = e.target.closest("[data-cat]"); if (!b) return;
    state.cat = b.dataset.cat; renderChips();
  });
  els.fParts.addEventListener("click", function (e) {
    var b = e.target.closest("[data-part]"); if (!b) return;
    var m = b.dataset.part, i = state.participants.indexOf(m);
    if (i >= 0) state.participants.splice(i, 1); else state.participants.push(m);
    renderChips();
  });

  /* ---------- 匯率：每天自動更新一次，抓不到就用備用值 ---------- */
  function loadRate() {
    var today = localDate();
    try {
      var cache = JSON.parse(localStorage.getItem(LS_RATE) || "null");
      if (cache && cache.day === today && cache.rate > 0) {
        state.rate = cache.rate; state.rateDate = cache.date || today;
        showRate(); return;
      }
    } catch (e) {}
    fetch("https://api.frankfurter.dev/v1/latest?base=JPY&symbols=TWD")
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.rates && d.rates.TWD > 0) {
          state.rate = d.rates.TWD; state.rateDate = d.date || today;
          localStorage.setItem(LS_RATE, JSON.stringify({ day: today, rate: state.rate, date: state.rateDate }));
        }
        showRate();
      })
      .catch(function () { showRate(); });
  }
  function showRate() {
    els.rateInfo.textContent = "1 日圓 ≈ " + state.rate.toFixed(4) + " 台幣" +
      (state.rateDate ? "（" + state.rateDate + " 更新）" : "（備用匯率）");
    if (!els.fRate.value) els.fRate.value = state.rate.toFixed(4);
  }

  /* ---------- 資料層：試算表同步 / 本機試用 ---------- */
  function setStatus(text, cls) {
    els.status.textContent = text;
    els.status.className = "exp-status " + (cls || "");
  }
  function localLoad() {
    try { state.items = JSON.parse(localStorage.getItem(LS_KEY) || "[]").map(function (it) { it.date = normalizeDate(it.date); return it; }); }
    catch (e) { state.items = []; }
  }
  function localSave() { localStorage.setItem(LS_KEY, JSON.stringify(state.items)); }

  function apiGet() {
    var url = API + (API.indexOf("?") >= 0 ? "&" : "?") +
      "action=list&token=" + encodeURIComponent(state.code);
    return fetch(url).then(function (r) { return r.json(); });
  }
  function apiPost(payload) {
    payload.token = state.code;
    // 用 text/plain 送出，避免瀏覽器先發 CORS 預檢請求（Apps Script 不處理預檢）
    return fetch(API, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json(); });
  }

  function refresh(manual) {
    if (!API) {
      localLoad(); render();
      setStatus("本機試用模式", "warn");
      return Promise.resolve();
    }
    if ((state.syncing || state.pending > 0) && !manual) return Promise.resolve();
    state.syncing = true;
    return apiGet().then(function (d) {
      state.syncing = false;
      if (!d || !d.ok) throw new Error((d && d.error) || "讀取失敗");
      state.items = (d.items || []).map(function (it) { it.date = normalizeDate(it.date); return it; });
      state.lastSync = new Date();
      setStatus("已同步", "ok");
      els.syncTime.textContent = "最後同步 " +
        state.lastSync.toTimeString().slice(0, 8);
      render();
    }).catch(function (err) {
      state.syncing = false;
      setStatus("同步失敗：" + err.message, "err");
    });
  }

  function saveItem(item) {
    // 樂觀更新：先立刻顯示在畫面上，背景再同步到試算表，不用等
    var idx = state.items.findIndex(function (x) { return x.id === item.id; });
    var backup = idx >= 0 ? state.items[idx] : null;
    if (idx >= 0) state.items[idx] = item; else state.items.push(item);
    render();
    if (!API) { localSave(); return Promise.resolve(); }
    state.pending++;
    setStatus("同步中…", "warn");
    return apiPost({ action: backup ? "update" : "add", item: item })
      .then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || "儲存失敗");
        state.pending--;
        setStatus("已同步", "ok");
        return refresh(true);
      })
      .catch(function (err) {
        state.pending--;
        // 同步失敗就還原畫面，避免以為存好了
        if (backup) state.items[idx] = backup;
        else state.items = state.items.filter(function (x) { return x.id !== item.id; });
        render();
        setStatus("同步失敗", "err");
        throw err;
      });
  }
  function deleteItem(id) {
    var backup = state.items.slice();
    state.items = state.items.filter(function (x) { return x.id !== id; });
    render();
    if (!API) { localSave(); return Promise.resolve(); }
    state.pending++;
    setStatus("同步中…", "warn");
    return apiPost({ action: "delete", id: id }).then(function (d) {
      if (!d || !d.ok) throw new Error((d && d.error) || "刪除失敗");
      state.pending--;
      setStatus("已同步", "ok");
      return refresh(true);
    }).catch(function (err) {
      state.pending--;
      state.items = backup;
      render();
      setStatus("同步失敗", "err");
      throw err;
    });
  }

  /* ---------- 計算 ---------- */
  function toTwd(it) {
    var amt = Number(it.amount) || 0;
    return it.currency === "JPY" ? amt * (Number(it.rate) || state.rate) : amt;
  }
  function compute() {
    var totalTwd = 0, totalJpy = 0;
    var people = {};
    MEMBERS.forEach(function (m) { people[m] = { paid: 0, share: 0 }; });
    state.items.forEach(function (it) {
      var twd = toTwd(it);
      totalTwd += twd;
      if (it.currency === "JPY") totalJpy += Number(it.amount) || 0;
      if (!people[it.payer]) people[it.payer] = { paid: 0, share: 0 };
      people[it.payer].paid += twd;
      var parts = (it.participants && it.participants.length) ? it.participants : MEMBERS;
      parts.forEach(function (m) {
        if (!people[m]) people[m] = { paid: 0, share: 0 };
        people[m].share += twd / parts.length;
      });
    });
    // 貪婪結算：欠最多的人先還給墊最多的人
    var bal = Object.keys(people).map(function (m) {
      return { name: m, v: people[m].paid - people[m].share };
    });
    var transfers = [];
    for (var guard = 0; guard < 100; guard++) {
      bal.sort(function (a, b) { return b.v - a.v; });
      var rich = bal[0], poor = bal[bal.length - 1];
      if (!rich || !poor || rich.v < 0.5 || poor.v > -0.5) break;
      var amt = Math.min(rich.v, -poor.v);
      transfers.push({ from: poor.name, to: rich.name, amount: amt });
      rich.v -= amt; poor.v += amt;
    }
    return { totalTwd: totalTwd, totalJpy: totalJpy, people: people, transfers: transfers };
  }

  /* ---------- 渲染 ---------- */
  function render() {
    var c = compute();
    els.totalTwd.textContent = "NT$" + fmt(c.totalTwd);
    els.totalJpy.textContent = "¥" + fmt(c.totalJpy);

    if (!state.items.length) {
      els.list.innerHTML = '<div class="exp-empty">還沒有花費紀錄，點「＋ 新增花費」記第一筆吧</div>';
    } else {
      var sorted = state.items.slice().sort(function (a, b) {
        return (b.date + b.createdAt) < (a.date + a.createdAt) ? -1 : 1;
      });
      var html = "", lastDay = "";
      sorted.forEach(function (it) {
        if (it.date !== lastDay) {
          lastDay = it.date;
          html += '<div class="exp-day">' + esc(it.date) + "</div>";
        }
        var sym = it.currency === "JPY" ? "¥" : "NT$";
        var parts = (it.participants || []).join("、");
        html += '<div class="exp-item"><div class="main">' +
          '<div class="title">' + esc(it.title) +
          ' <span class="pill yellow">' + esc(it.category) + "</span></div>" +
          '<div class="sub2">' + esc(it.payer) + " 付的 · 分給 " + esc(parts) +
          (it.note ? " · " + esc(it.note) : "") + "</div></div>" +
          '<div class="amt"><div>' + sym + fmt(it.amount) + "</div>" +
          (it.currency === "JPY" ? '<div class="twd">≈ NT$' + fmt(toTwd(it)) + "</div>" : "") +
          "</div>" +
          '<div class="ops">' +
          '<button type="button" data-edit="' + esc(it.id) + '" title="修改" aria-label="修改"><svg viewBox="0 0 24 24" fill="none" stroke="#3E3A39" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg></button>' +
          '<button type="button" data-del="' + esc(it.id) + '" title="刪除" aria-label="刪除"><svg viewBox="0 0 24 24" fill="none" stroke="#3E3A39" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 15h10l1-15M10 11v6M14 11v6"/></svg></button></div></div>';
      });
      els.list.innerHTML = '<ul class="exp-list">' + html + "</ul>";
    }

    var rows = MEMBERS.map(function (m) {
      var p = c.people[m] || { paid: 0, share: 0 };
      var bal = p.paid - p.share;
      return "<tr><td>" + esc(m) + "</td><td>NT$" + fmt(p.paid) + "</td><td>NT$" +
        fmt(p.share) + '</td><td class="' + (bal >= 0 ? "pos" : "neg") + '">' +
        (bal >= 0 ? "+" : "−") + "NT$" + fmt(Math.abs(bal)) + "</td></tr>";
    }).join("");
    els.people.innerHTML = '<table class="exp-table"><tr><th>成員</th><th>已付</th><th>應分攤</th><th>差額</th></tr>' + rows + "</table>";

    els.settle.innerHTML = c.transfers.length
      ? c.transfers.map(function (t) {
          return "<li>" + esc(t.from) + " → " + esc(t.to) + "：NT$" + fmt(t.amount) + "</li>";
        }).join("")
      : '<li style="background:var(--paper)">目前不用互相轉帳</li>';
    state._transfers = c.transfers;
  }

  /* ---------- 表單 ---------- */
  function openForm(item) {
    state.editingId = item ? item.id : null;
    els.fDate.value = item ? normalizeDate(item.date) : localDate();
    els.fTitle.value = item ? item.title : "";
    els.fAmount.value = item ? item.amount : "";
    els.fCurrency.value = item ? item.currency : "JPY";
    var savedPayer = localStorage.getItem(LS_PAYER);
    els.fPayer.value = item ? item.payer
      : (MEMBERS.indexOf(savedPayer) >= 0 ? savedPayer : MEMBERS[0]);
    els.fRate.value = item ? item.rate : state.rate.toFixed(4);
    els.fNote.value = item ? (item.note || "") : "";
    state.cat = item ? item.category : "餐飲";
    state.participants = item && item.participants && item.participants.length
      ? item.participants.slice() : MEMBERS.slice();
    els.fSubmit.textContent = item ? "儲存修改" : "存起來";
    renderChips();
    els.form.hidden = false;
    els.form.scrollIntoView({ behavior: "smooth", block: "center" });
    els.fTitle.focus();
  }
  $("#expAddBtn").addEventListener("click", function () { openForm(null); });
  $("#fCancel").addEventListener("click", function () { els.form.hidden = true; });
  els.form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (!state.participants.length) { alert("至少選一個分帳的人"); return; }
    var old = state.items.find(function (x) { return x.id === state.editingId; });
    var item = {
      id: state.editingId || uid(),
      date: els.fDate.value,
      title: els.fTitle.value.trim(),
      category: state.cat,
      amount: Number(els.fAmount.value),
      currency: els.fCurrency.value,
      rate: Number(els.fRate.value) || state.rate,
      payer: els.fPayer.value,
      participants: state.participants.slice(),
      note: els.fNote.value.trim(),
      createdAt: old ? old.createdAt : new Date().toISOString()
    };
    if (!item.title || !(item.amount > 0)) { alert("項目和金額要填好喔"); return; }
    els.form.hidden = true;
    saveItem(item).catch(function (err) {
      alert("同步失敗，這筆沒有存進試算表：" + err.message);
    });
  });

  els.fPayer.addEventListener("change", function () {
    localStorage.setItem(LS_PAYER, els.fPayer.value);
  });

  els.list.addEventListener("click", function (e) {
    var ed = e.target.closest("[data-edit]"), del = e.target.closest("[data-del]");
    if (ed) {
      var it = state.items.find(function (x) { return x.id === ed.dataset.edit; });
      if (it) openForm(it);
    }
    if (del) {
      var it2 = state.items.find(function (x) { return x.id === del.dataset.del; });
      if (it2) {
        deleteItem(it2.id).catch(function (err) { alert("刪除失敗：" + err.message); });
        showUndo(it2);
      }
    }
  });


  /* 刪除後 6 秒內可復原（取代確認提示） */
  var undoTimer = null;
  function showUndo(item) {
    var old = document.querySelector(".exp-undo");
    if (old) old.remove();
    var bar = document.createElement("div");
    bar.className = "exp-undo";
    bar.innerHTML = "<span>已刪除「" + esc(item.title) + "」</span>";
    var btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "復原";
    btn.addEventListener("click", function () {
      bar.remove();
      saveItem(item).catch(function (err) { alert("復原失敗：" + err.message); });
    });
    bar.appendChild(btn);
    document.body.appendChild(bar);
    clearTimeout(undoTimer);
    undoTimer = setTimeout(function () { bar.remove(); }, 6000);
  }

  /* ---------- 密碼 / 重新整理 / 匯出 ---------- */
  var codeInput = $("#expCode");
  if (codeInput) {
    codeInput.value = state.code;
    $("#expCodeSave").addEventListener("click", function () {
      state.code = codeInput.value.trim();
      localStorage.setItem(LS_CODE, state.code);
      refresh(true);
    });
  }
  $("#expRefresh").addEventListener("click", function () { refresh(true); });
  $("#expCsv").addEventListener("click", function () {
    var lines = ["日期,項目,分類,金額,幣別,匯率,換算台幣,付款人,分帳成員,備註"];
    state.items.forEach(function (it) {
      lines.push([it.date, it.title, it.category, it.amount, it.currency, it.rate,
        Math.round(toTwd(it)), it.payer, (it.participants || []).join("/"), it.note || ""]
        .map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(","));
    });
    var blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "okinawa-expenses.csv";
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $("#expCopySettle").addEventListener("click", function () {
    var c = compute();
    var text = "沖繩記帳分帳結果（總計 NT$" + fmt(c.totalTwd) + "）\n" +
      (c.transfers.length
        ? c.transfers.map(function (t) {
            return t.from + " → " + t.to + "：NT$" + fmt(t.amount);
          }).join("\n")
        : "目前不用互相轉帳");
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(function () { alert("已複製，可以貼到家人群組了"); });
    } else { prompt("複製這段文字：", text); }
  });


  /* ---------- 語音記帳：瀏覽器內建語音辨識，辨識後填入表單確認，不直接存 ---------- */
  function chineseNumber(str) {
    var digits = { "零":0,"一":1,"二":2,"兩":2,"三":3,"四":4,"五":5,"六":6,"七":7,"八":8,"九":9 };
    var units = { "十":10,"百":100,"千":1000,"萬":10000 };
    var total = 0, section = 0, num = 0, has = false, lastUnit = 0, zeroAfterUnit = false;
    for (var i = 0; i < str.length; i++) {
      var ch = str[i];
      if (ch in digits) {
        if (ch === "零" && lastUnit) zeroAfterUnit = true;
        num = digits[ch]; has = true;
      }
      else if (ch in units) {
        var u = units[ch];
        if (u === 10000) { section = (section + num) * u; total += section; section = 0; }
        else { section += (num || 1) * u; }
        num = 0; has = true; lastUnit = u; zeroAfterUnit = false;
      }
    }
    // 口語省略：一千二=1200、一萬二=12000、三百五=350；有一千零二這種零就不縮放
    if (num > 0 && lastUnit > 10 && !zeroAfterUnit) num = num * (lastUnit / 10);
    return has ? total + section + num : 0;
  }
  function parseVoice(text) {
    var t = text.replace(/,/g, "").trim();
    var currency = /台幣|臺幣|NT\$?|元台/.test(t) ? "TWD" : "JPY";
    var amount = 0, amountText = "";
    // 金額候選：優先選後面接幣別的，其次選最大的，避免「三人午餐一千二」抓到三
    var candidates = [], mm;
    var digitRe = /\d+(?:\.\d+)?/g;
    while ((mm = digitRe.exec(t)) !== null) {
      candidates.push({ text: mm[0], value: Number(mm[0]),
        nearCurrency: /^(日圓|日元|円|台幣|臺幣|塊|元)/.test(t.slice(mm.index + mm[0].length)) });
    }
    if (!candidates.length) {
      var cnRe = /[零一二兩三四五六七八九十百千萬]+/g;
      while ((mm = cnRe.exec(t)) !== null) {
        candidates.push({ text: mm[0], value: chineseNumber(mm[0]),
          nearCurrency: /^(日圓|日元|円|台幣|臺幣|塊|元)/.test(t.slice(mm.index + mm[0].length)) });
      }
    }
    candidates.sort(function (a, b) {
      return (b.nearCurrency - a.nearCurrency) || (b.value - a.value);
    });
    if (candidates.length) { amount = candidates[0].value; amountText = candidates[0].text; }
    var catMap = [
      ["住宿", /飯店|住宿|旅館|民宿|房費/],
      ["伴手禮", /伴手禮|禮物|送人|土產/],
      ["門票", /門票|票|水族館|入場|參觀/],
      ["交通", /車|油|停車|高速|單軌|計程車|巴士|ETC|過路/],
      ["餐飲", /餐|吃|飯|麵|咖啡|飲料|早餐|午餐|晚餐|拉麵|壽司|燒肉|冰/],
      ["購物", /買|購物|藥妝|衣服|鞋|包|超市|便利商店/]
    ];
    var cat = "其他";
    for (var i = 0; i < catMap.length; i++) {
      if (catMap[i][1].test(t)) { cat = catMap[i][0]; break; }
    }
    var payer = null;
    MEMBERS.forEach(function (name) {
      if (t.indexOf(name + "付") >= 0 || t.indexOf(name + "刷") >= 0) payer = name;
    });
    var title = t.replace(amountText, "");
    // 先拿掉「昆付的／媽媽刷的」，再清幣別和付款字眼，順序反了名字會留在標題裡
    MEMBERS.forEach(function (name) {
      title = title
        .replace(name + name + "付的", "").replace(name + name + "刷的", "")
        .replace(name + "付的", "").replace(name + "刷的", "")
        .replace(name + "付", "").replace(name + "刷", "");
    });
    title = title
      .replace(/日圓|日元|円|台幣|臺幣|NT\$?|塊錢|塊|元/g, "")
      .replace(/付的|付款|刷卡/g, "");
    title = title.replace(/\s+/g, " ").trim();
    return { title: title || cat, amount: amount, currency: currency, category: cat, payer: payer };
  }
  $("#expVoiceBtn").addEventListener("click", function () {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      alert("這個瀏覽器不支援語音辨識。Android 用 Chrome、iPhone 用 Safari 新版通常可以；不行就用打字的。");
      return;
    }
    var btn = $("#expVoiceBtn");
    var rec = new SR();
    rec.lang = "zh-TW";
    rec.interimResults = false;
    btn.textContent = "🎤 聆聽中…請說話";
    btn.classList.add("exp-voice-listening");
    rec.onresult = function (e) {
      var text = e.results[0][0].transcript;
      var v = parseVoice(text);
      openForm(null);
      els.fTitle.value = v.title;
      if (v.amount > 0) els.fAmount.value = v.amount;
      els.fCurrency.value = v.currency;
      state.cat = v.category;
      if (v.payer) els.fPayer.value = v.payer;
      els.fNote.value = "語音：" + text;
      renderChips();
    };
    rec.onerror = function (e) {
      alert("語音辨識失敗（" + e.error + "）。確認有允許麥克風權限，再試一次。");
    };
    rec.onend = function () {
      btn.textContent = "🎤 語音記帳";
      btn.classList.remove("exp-voice-listening");
    };
    rec.start();
  });

  /* ---------- 記帳浮標 ---------- */
  var fab = document.createElement("button");
  fab.type = "button";
  fab.className = "exp-fab";
  fab.textContent = "＋ 記帳";
  fab.addEventListener("click", function () {
    document.getElementById("expenses").scrollIntoView({ behavior: "smooth" });
    setTimeout(function () { openForm(null); }, 350);
  });
  document.body.appendChild(fab);

  /* ---------- 啟動 + 自動同步 ---------- */
  loadRate();
  renderChips();
  refresh(true);
  if (API) {
    setInterval(function () { if (!document.hidden) refresh(false); }, 8000);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) refresh(false);
    });
  }
})();

/* 頂端大分類釘選：星號點下去，該分類排到選單最前面（存在自己手機） */
(function () {
  var box = document.getElementById("navLinks");
  if (!box) return;
  var KEY = "oki2027:nav-pins";
  function getPins() {
    try { return JSON.parse(localStorage.getItem(KEY) || "[]"); }
    catch (e) { return []; }
  }
  var links = Array.prototype.slice.call(box.querySelectorAll("a[href^='#']"));
  links.forEach(function (a, i) {
    a.dataset.order = i;
    var star = document.createElement("span");
    star.className = "nav-star";
    star.title = "釘選到最前面";
    a.appendChild(star);
    star.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      var id = a.getAttribute("href");
      var pins = getPins(), idx = pins.indexOf(id);
      if (idx >= 0) pins.splice(idx, 1); else pins.push(id);
      localStorage.setItem(KEY, JSON.stringify(pins));
      render();
    });
  });
  function render() {
    var pins = getPins();
    links.slice().sort(function (a, b) {
      var pa = pins.indexOf(a.getAttribute("href")) >= 0 ? 0 : 1;
      var pb = pins.indexOf(b.getAttribute("href")) >= 0 ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return Number(a.dataset.order) - Number(b.dataset.order);
    }).forEach(function (a) {
      var on = pins.indexOf(a.getAttribute("href")) >= 0;
      var star = a.querySelector(".nav-star");
      star.textContent = on ? "★" : "☆";
      star.classList.toggle("on", on);
      box.appendChild(a);
    });
  }
  render();
})();
