import { DASHBOARD_ACTIONS } from './actions.js';

/**
 * The dashboard page (Commit 8): plain HTML, CSS and a small script. No build
 * step and no framework. The script builds every element with textContent, so
 * data from the server is never parsed as HTML. The script is served from its
 * own URL, so the page needs no inline script.
 */

export function dashboardHtml(): string {
  return `<!doctype html>
<html lang="fa" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nova — داشبورد مدیر</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f7f9; --fg:#1d2330; --muted:#6b7280; --card:#fff; --line:#e3e6ec; --accent:#2563eb; --bad:#b91c1c; --warn:#b45309; --ok:#15803d; }
  @media (prefers-color-scheme: dark) { :root { --bg:#12151c; --fg:#e6e9f0; --muted:#9aa3b2; --card:#1b2030; --line:#2a3142; --accent:#60a5fa; --bad:#f87171; --warn:#fbbf24; --ok:#4ade80; } }
  * { box-sizing: border-box; }
  body { margin:0; font-family: Tahoma, "Vazirmatn", system-ui, sans-serif; background:var(--bg); color:var(--fg); font-size:14px; }
  header { display:flex; align-items:center; gap:12px; padding:12px 20px; background:var(--card); border-bottom:1px solid var(--line); flex-wrap:wrap; }
  header h1 { font-size:16px; margin:0 12px 0 0; }
  .pill { padding:2px 10px; border-radius:999px; border:1px solid var(--line); font-size:12px; }
  .pill.ok { color:var(--ok); } .pill.bad { color:var(--bad); }
  .muted { color:var(--muted); font-size:12px; }
  #stop { display:none; margin:12px 20px 0; padding:10px 14px; border:1px solid var(--bad); border-radius:8px; color:var(--bad); background:var(--card); align-items:center; gap:12px; flex-wrap:wrap; }
  #stop.on { display:flex; }
  main { display:grid; grid-template-columns: minmax(0,1.6fr) minmax(0,1fr); gap:16px; padding:16px 20px; }
  section { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px 14px; min-width:0; }
  section h2 { font-size:14px; margin:0 0 10px; }
  .wide { grid-column: 1 / -1; }
  .cards { display:grid; grid-template-columns: repeat(auto-fit, minmax(120px,1fr)); gap:10px; }
  .card { border:1px solid var(--line); border-radius:8px; padding:10px; }
  .card b { display:block; font-size:22px; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:start; padding:6px 6px; border-bottom:1px solid var(--line); vertical-align:top; overflow-wrap:anywhere; }
  th { color:var(--muted); font-weight:600; font-size:12px; }
  tr.click { cursor:pointer; } tr.click:hover { background:rgba(37,99,235,.06); }
  tr.sel { background:rgba(37,99,235,.12); }
  .st { font-weight:600; font-size:12px; }
  .st.RUNNING { color:var(--accent); } .st.WAITING_FOR_USER { color:var(--warn); } .st.FAILED { color:var(--bad); } .st.COMPLETED { color:var(--ok); } .st.CREATED { color:var(--muted); }
  .ltr { direction:ltr; unicode-bidi:embed; font-family: ui-monospace, Menlo, Consolas, monospace; font-size:12px; }
  button { font:inherit; padding:6px 12px; border-radius:6px; border:1px solid var(--accent); background:var(--accent); color:#fff; cursor:pointer; margin:2px 0; }
  button.secondary { background:transparent; color:var(--accent); }
  button.danger { background:var(--bad); border-color:var(--bad); }
  button:disabled { opacity:.45; cursor:not-allowed; }
  .actions { display:flex; gap:8px; flex-wrap:wrap; margin:8px 0; }
  #flash { margin-top:8px; font-size:13px; min-height:1.2em; }
  #flash.bad { color:var(--bad); } #flash.ok { color:var(--ok); }
  dl { display:grid; grid-template-columns: max-content 1fr; gap:4px 12px; margin:0; font-size:13px; }
  dt { color:var(--muted); }
  dd { margin:0; overflow-wrap:anywhere; }
  .empty { color:var(--muted); padding:12px 0; }
  @media (max-width: 900px) { main { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<header>
  <h1>Nova — داشبورد مدیر</h1>
  <span id="health" class="pill">در حال بارگذاری…</span>
  <span id="refreshed" class="muted"></span>
  <span class="muted">فقط مدیریت: بدون ارسال مستقیم به سایت‌ها</span>
</header>
<div id="stop">
  <span id="stop-text"></span>
  <button id="clear-stop" class="danger" type="button">پاک‌کردن توقف اضطراری</button>
</div>
<main>
  <section class="wide">
    <h2>وضعیت Taskها</h2>
    <div id="cards" class="cards"></div>
  </section>

  <section>
    <h2>Taskها</h2>
    <div id="tasks"></div>
  </section>

  <section id="detail">
    <h2>جزئیات Task</h2>
    <div id="detail-body" class="empty">یک Task را از فهرست انتخاب کنید.</div>
    <div id="flash" role="status" aria-live="polite"></div>
  </section>

  <section>
    <h2>Queue</h2>
    <div id="queue"></div>
  </section>

  <section>
    <h2>اعلان‌ها (Notices)</h2>
    <div id="notices"></div>
  </section>

  <section class="wide">
    <h2>تأیید ارسال پیام‌رسان‌ها (Send Approval)</h2>
    <div class="muted">هر درخواست برای یک تلاش ارسال است و فقط یک‌بار مصرف می‌شود. فقط درخواست‌های «در انتظار» متن پیش‌نویس را نشان می‌دهند.</div>
    <div id="send-requests"></div>
  </section>

  <section class="wide">
    <h2>سلامت و Metrics</h2>
    <div id="health-detail" class="muted"></div>
  </section>
</main>
<script src="/app.js"></script>
</body>
</html>`;
}

export function dashboardScript(): string {
  const actions = JSON.stringify(DASHBOARD_ACTIONS);
  return `"use strict";
(function () {
  var ACTIONS = ${actions};
  var STATE_FA = {
    CREATED: "در صف ساخت", RUNNING: "در حال اجرا", WAITING_FOR_USER: "منتظر مدیر",
    COMPLETED: "کامل شد", FAILED: "ناموفق"
  };
  var selected = null;
  var REQUEST_FA = {
    pending: "در انتظار تأیید (Pending Approval)", approved: "تأیید شده، مصرف نشده (Approved, unused)",
    consumed: "مصرف شده (Consumed)", expired: "منقضی (Expired)", rejected: "رد شده (Rejected)"
  };
  var CORE_FA = {
    "not-requested": "-", pending: "در انتظار تأیید (Pending Approval)",
    "approved-unused": "تأیید شده، مصرف نشده (Approved, unused)", consumed: "مصرف شده (Consumed)"
  };

  function h(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (key === "text") { node.textContent = value; }
        else if (key === "onclick") { node.addEventListener("click", value); }
        else if (key === "className") { node.className = value; }
        else if (key === "disabled") { node.disabled = !!value; }
        else { node.setAttribute(key, String(value)); }
      });
    }
    (children || []).forEach(function (child) {
      if (child === null || child === undefined) { return; }
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return node;
  }
  function clear(node) { while (node.firstChild) { node.removeChild(node.firstChild); } }
  function $(id) { return document.getElementById(id); }
  function short(id) { return String(id).slice(0, 8); }
  function stateLabel(state) { return (STATE_FA[state] || state) + " (" + state + ")"; }
  function flash(text, ok) { var box = $("flash"); box.textContent = text; box.className = ok ? "ok" : "bad"; }

  function request(path, options) {
    return fetch(path, options || {}).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        if (!response.ok) { throw new Error((body && body.error) || ("خطا " + response.status)); }
        return body;
      });
    });
  }

  function renderCards(data) {
    var counts = { CREATED: 0, RUNNING: 0, WAITING_FOR_USER: 0, COMPLETED: 0, FAILED: 0 };
    data.tasks.forEach(function (t) { counts[t.state] = (counts[t.state] || 0) + 1; });
    var drafts = data.tasks.reduce(function (n, t) { return n + t.pendingDrafts.length; }, 0);
    var cards = [
      ["RUNNING", counts.RUNNING], ["WAITING", counts.WAITING_FOR_USER], ["FAILED", counts.FAILED],
      ["COMPLETED", counts.COMPLETED], ["CREATED", counts.CREATED], ["پیش‌نویس منتظر تأیید", drafts],
      ["ردیف صف", data.queue.length], ["رویداد ثبت‌شده", Object.keys(data.metrics.events).reduce(function (n, k) { return n + data.metrics.events[k]; }, 0)]
    ];
    var box = $("cards"); clear(box);
    cards.forEach(function (pair) {
      box.appendChild(h("div", { className: "card" }, [h("span", { className: "muted", text: pair[0] }), h("b", { text: String(pair[1]) })]));
    });
  }

  function renderTasks(data) {
    var box = $("tasks"); clear(box);
    if (data.tasks.length === 0) { box.appendChild(h("div", { className: "empty", text: "هنوز Taskی ثبت نشده است." })); return; }
    var rows = data.tasks.map(function (t) {
      var row = h("tr", { className: "click" + (selected === t.taskId ? " sel" : ""), onclick: function () { selectTask(t.taskId); } }, [
        h("td", null, [h("span", { className: "st " + t.state, text: STATE_FA[t.state] || t.state })]),
        h("td", null, [h("span", { className: "ltr", text: short(t.taskId) })]),
        h("td", null, [h("span", { className: "ltr", text: short(t.correlationId) })]),
        h("td", { text: t.currentStep + "/" + t.totalSteps }),
        h("td", null, [h("span", { className: "muted", text: t.updatedAt.replace("T", " ").slice(0, 19) })]),
        h("td", null, t.pendingDrafts.length > 0 ? [h("span", { className: "pill", text: "پیش‌نویس: " + t.pendingDrafts.length })] : [])
      ]);
      return row;
    });
    box.appendChild(h("table", null, [
      h("thead", null, [h("tr", null, ["وضعیت", "Task", "Correlation", "مرحله", "به‌روزرسانی", ""].map(function (label) { return h("th", { text: label }); }))]),
      h("tbody", null, rows)
    ]));
  }

  function renderQueue(data) {
    var box = $("queue"); clear(box);
    if (data.queue.length === 0) { box.appendChild(h("div", { className: "empty", text: "صف خالی است." })); return; }
    box.appendChild(h("table", null, [
      h("thead", null, [h("tr", null, ["Task", "وضعیت صف", "اجرا پس از", "وضعیت Task"].map(function (l) { return h("th", { text: l }); }))]),
      h("tbody", null, data.queue.map(function (q) {
        return h("tr", null, [
          h("td", null, [h("span", { className: "ltr", text: short(q.taskId) })]),
          h("td", { text: q.status }),
          h("td", null, [h("span", { className: "ltr", text: q.runAfter || "-" })]),
          h("td", null, [h("span", { className: "st " + q.state, text: q.state })])
        ]);
      }))
    ]));
  }

  function renderNotices(data) {
    var box = $("notices"); clear(box);
    if (data.notices.length === 0) { box.appendChild(h("div", { className: "empty", text: "اعلانی ثبت نشده است." })); return; }
    box.appendChild(h("table", null, [
      h("thead", null, [h("tr", null, ["زمان", "Task", "نوع", "دلیل", "کار مدیر"].map(function (l) { return h("th", { text: l }); }))]),
      h("tbody", null, data.notices.map(function (n) {
        return h("tr", null, [
          h("td", null, [h("span", { className: "muted", text: n.at.replace("T", " ").slice(0, 19) })]),
          h("td", null, [h("span", { className: "ltr", text: short(n.taskId) })]),
          h("td", { text: n.kind }),
          h("td", { text: n.reason }),
          h("td", { text: n.action === "wait-retry" ? "صبر تا زمان تلاش مجدد" : n.action === "approve-send" ? "تأیید ارسال" : n.action === "resume" ? "بررسی گفتگو و ادامه" : (n.action || "-") })
        ]);
      }))
    ]));
  }

  function renderSendRequests(rows, box) {
    clear(box);
    if (rows.length === 0) { box.appendChild(h("div", { className: "empty", text: "درخواست تأیید ارسالی ثبت نشده است." })); return; }
    box.appendChild(h("table", null, [
      h("thead", null, [h("tr", null, ["زمان", "Adapter", "Task", "وضعیت", "متن پیش‌نویس", "اعتبار تا", ""].map(function (l) { return h("th", { text: l }); }))]),
      h("tbody", null, rows.map(function (r) {
        var pending = r.status === "pending";
        return h("tr", null, [
          h("td", null, [h("span", { className: "muted ltr", text: r.createdAt.replace("T", " ").slice(0, 19) })]),
          h("td", null, [h("span", { className: "ltr", text: r.adapterId })]),
          h("td", null, [h("span", { className: "ltr", text: short(r.taskId) })]),
          h("td", { text: REQUEST_FA[r.status] || r.status }),
          h("td", { text: pending && r.preview !== null ? r.preview : "—" }),
          h("td", null, [h("span", { className: "muted ltr", text: r.expiresAt.replace("T", " ").slice(0, 19) })]),
          h("td", null, pending ? [
            button("تأیید این ارسال", "approve-request", { requestId: r.requestId }, ""),
            button("رد", "reject-request", { requestId: r.requestId }, "danger")
          ] : [])
        ]);
      }))
    ]));
  }

  function renderSendRequestsAll(data) { renderSendRequests(data.sendRequests, $("send-requests")); }

  function renderHealth(data) {
    var ok = data.health.ok;
    var pill = $("health");
    pill.className = "pill " + (ok ? "ok" : "bad");
    pill.textContent = ok ? "سالم" : "نیاز به توجه";
    var m = data.metrics;
    $("health-detail").textContent = "تعداد Taskها: " + JSON.stringify(m.tasks) + " — صف: " + JSON.stringify(data.health.queue) + " — قفل‌ها: " + data.health.leases + " — " + (data.health.adaptersChecked === 0 ? "Adapterها در این داشبورد بررسی نمی‌شوند (npm run live-check)." : "");
    var stop = $("stop");
    if (data.emergencyStop) {
      stop.className = "on";
      $("stop-text").textContent = "توقف اضطراری فعال است از " + data.emergencyStop.by + " (" + data.emergencyStop.reason + ") — هیچ پیامی نوشته یا ارسال نمی‌شود.";
    } else {
      stop.className = "";
      $("stop-text").textContent = "";
    }
  }

  function renderDetail(detail) {
    var box = $("detail-body"); clear(box);
    var s = detail.status;
    box.className = "";
    var actions = [];
    if (s.state === "FAILED") { actions.push(button("شروع تلاش تازه (retry)", "retry", { taskId: s.taskId }, "secondary")); }
    if (s.state === "WAITING_FOR_USER" || s.state === "CREATED") { actions.push(button("ادامه (resume)", "resume", { taskId: s.taskId }, "")); }
    box.appendChild(h("dl", null, [
      h("dt", { text: "Task" }), h("dd", null, [h("span", { className: "ltr", text: s.taskId })]),
      h("dt", { text: "وضعیت" }), h("dd", { text: stateLabel(s.state) }),
      h("dt", { text: "مرحله" }), h("dd", { text: s.currentStep + " از " + s.totalSteps + " (تلاش " + s.attempt + ")" }),
      h("dt", { text: "صف" }), h("dd", { text: (s.queue || "-") + (s.runAfter ? " — پس از " + s.runAfter : "") }),
      h("dt", { text: "توقف" }), h("dd", { text: s.stop ? (s.stop.kind + ": " + s.stop.reason) : "-" }),
      h("dt", { text: "خطا" }), h("dd", { text: s.error || "-" })
    ]));
    box.appendChild(h("div", { className: "actions" }, actions));
    if (detail.pendingDrafts.length > 0) {
      box.appendChild(h("h2", { text: "پیش‌نویس‌های منتظر تأیید ارسال" }));
      detail.pendingDrafts.forEach(function (d) {
        box.appendChild(h("div", { className: "actions" }, [
          h("span", { className: "ltr", text: "پیام " + short(d.messageId) + " → " + d.toId }),
          h("span", { className: "muted", text: CORE_FA[d.approval] || d.approval }),
          button("تأیید ارسال این پیش‌نویس", "approve-send", { messageId: d.messageId }, "")
        ]));
      });
      box.appendChild(h("div", { className: "muted", text: "تأیید فقط اجازه می‌دهد. ارسال واقعی وقتی انجام می‌شود که فرایندی که Adapterها را دارد Task را اجرا کند." }));
    }
    box.appendChild(h("h2", { text: "تأیید ارسال پیام‌رسان" }));
    var detailRequests = h("div", null, []);
    box.appendChild(detailRequests);
    renderSendRequests(detail.sendRequests, detailRequests);
    box.appendChild(h("h2", { text: "Timeline" }));
    if (detail.timeline.length === 0) { box.appendChild(h("div", { className: "empty", text: "رویدادی نیست." })); }
    else {
      box.appendChild(h("table", null, [
        h("thead", null, [h("tr", null, ["#", "زمان", "مرحله", "رویداد", "خلاصه"].map(function (l) { return h("th", { text: l }); }))]),
        h("tbody", null, detail.timeline.map(function (e) {
          return h("tr", null, [
            h("td", { text: String(e.index) }),
            h("td", null, [h("span", { className: "muted ltr", text: e.at.replace("T", " ").slice(0, 19) })]),
            h("td", { text: e.step === null ? "" : String(e.step) }),
            h("td", null, [h("span", { className: "ltr", text: e.type })]),
            h("td", { text: e.summary })
          ]);
        }))
      ]));
    }
  }

  function button(label, action, body, style) {
    return h("button", { type: "button", className: style, text: label, onclick: function () { runAction(action, body, label); } });
  }

  function runAction(action, body, label) {
    if (ACTIONS.indexOf(action) < 0) { return; }
    var question = {
      "retry": "یک تلاش تازه برای این Task شروع شود؟ (پیامی ارسال نمی‌شود)",
      "resume": "این Task در صف قرار گیرد؟ فرایندی که Adapterها را دارد آن را اجرا می‌کند.",
      "approve-send": "این پیش‌نویس برای ارسال تأیید شود؟ تأیید یک‌بار مصرف است.",
      "approve-request": "این ارسال تأیید شود؟ تأیید یک‌بار مصرف است و فقط برای همین متن و همین پیام اعمال می‌شود.",
      "reject-request": "این ارسال رد شود؟ پیش‌نویس در editor می‌ماند و چیزی ارسال نمی‌شود.",
      "clear-stop": "توقف اضطراری پاک شود؟ Taskهای منتظر همچنان باید ادامه داده شوند."
    }[action];
    if (!window.confirm(question)) { return; }
    request("/api/actions/" + action, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Nova-Action": "1" },
      body: JSON.stringify(body || {})
    }).then(function (result) {
      flash("انجام شد: " + label + (result.newTaskId ? " — Task تازه: " + short(result.newTaskId) : ""), true);
      refresh();
      if (selected) { selectTask(selected); }
    }).catch(function (error) {
      flash("انجام نشد: " + error.message, false);
    });
  }

  function selectTask(taskId) {
    selected = taskId;
    request("/api/tasks/" + encodeURIComponent(taskId)).then(renderDetail).catch(function (error) {
      flash("جزئیات Task خوانده نشد: " + error.message, false);
    });
    refresh();
  }

  function refresh() {
    return request("/api/overview").then(function (data) {
      renderHealth(data);
      renderCards(data);
      renderTasks(data);
      renderQueue(data);
      renderNotices(data);
      renderSendRequestsAll(data);
      $("refreshed").textContent = "به‌روزرسانی: " + new Date().toLocaleTimeString("fa-IR");
    }).catch(function (error) {
      $("health").className = "pill bad";
      $("health").textContent = "قطع ارتباط";
      flash("فهرست خوانده نشد: " + error.message, false);
    });
  }

  $("clear-stop").addEventListener("click", function () { runAction("clear-stop", {}, "پاک‌کردن توقف"); });
  refresh();
  window.setInterval(function () { refresh(); }, 4000);
})();
`;
}
