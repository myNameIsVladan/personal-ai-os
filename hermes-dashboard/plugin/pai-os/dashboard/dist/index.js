/*
 * Personal AI OS — Hermes dashboard plugin (plain IIFE, no build step).
 * React comes from the Hermes plugin SDK; this file must not bundle its own React.
 *
 * Data sources:
 *   - Tasks, comments, events: built-in Kanban plugin API   /api/plugins/kanban/...
 *   - Briefs/reports, opportunities, suggestions, today:    /api/plugins/pai-os/...  (plugin_api.py, files in ~/.hermes/pai)
 */
(function () {
  "use strict";

  var SDK = window.__HERMES_PLUGIN_SDK__;
  if (!SDK || !SDK.React || !window.__HERMES_PLUGINS__) {
    console.error("[pai-os] Hermes plugin SDK not found; plugin not registered.");
    return;
  }
  var React = SDK.React;
  var hooks = SDK.hooks || React;
  var useState = hooks.useState, useEffect = hooks.useEffect, useCallback = hooks.useCallback, useMemo = hooks.useMemo;
  var h = React.createElement;
  var Fragment = React.Fragment;

  var KANBAN = "/api/plugins/kanban";
  var PAI = "/api/plugins/pai-os";
  var REFRESH_MS = 30000;
  var BOARD_KEY = "pai-os:board";

  /** Selected Kanban board slug ("" = Hermes' current board). Persisted per browser. */
  var BOARD = "";
  try { BOARD = localStorage.getItem(BOARD_KEY) || ""; } catch (_) { /* ignore */ }

  /** Kanban API URL scoped to the selected board (every Kanban route accepts ?board=<slug>). */
  function kb(path) {
    var url = KANBAN + path;
    return BOARD ? url + (url.indexOf("?") === -1 ? "?" : "&") + "board=" + encodeURIComponent(BOARD) : url;
  }

  // ---------------------------------------------------------------------------
  // HTTP helpers
  // ---------------------------------------------------------------------------
  function errText(e) { return (e && (e.message || e.detail)) || String(e); }

  async function getJSON(url) {
    if (typeof SDK.fetchJSON === "function") return SDK.fetchJSON(url);
    var r = await fetch(url, { credentials: "same-origin" });
    if (!r.ok) throw new Error(r.status + " " + r.statusText);
    return r.json();
  }

  /** POST/PATCH with a JSON body. SDK.fetchJSON(url, init) is what the bundled Kanban plugin uses for writes
   *  (Hermes v0.23): it adds auth (loopback token or gated cookie) and the dashboard base path. */
  async function sendJSON(method, url, body) {
    var init = { method: method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) };
    if (typeof SDK.fetchJSON === "function") return SDK.fetchJSON(url, init);
    var r;
    if (typeof SDK.authedFetch === "function") r = await SDK.authedFetch(url, init);
    else r = await fetch(url, Object.assign({ credentials: "same-origin" }, init));
    if (!r.ok) {
      var detail = "";
      try { var j = await r.json(); detail = j.detail || j.error || ""; } catch (_) { /* ignore */ }
      throw new Error(r.status + (detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""));
    }
    return r.status === 204 ? {} : r.json();
  }

  // ---------------------------------------------------------------------------
  // Domain mapping
  // ---------------------------------------------------------------------------
  var LANES = [
    ["wait", "Čeka tebe", "st-wait"],
    ["doing", "U toku", "st-doing"],
    ["todo", "Za rad", "st-todo"],
    ["done", "Gotovo", "st-done"],
  ];
  var LANE = {}; LANES.forEach(function (l) { LANE[l[0]] = l; });
  var STATUS_LABEL = { triage: "Trijaža", todo: "Za rad", ready: "Spremno", scheduled: "Zakazano", running: "Radi", blocked: "Blokirano", review: "Pregled", done: "Gotovo", archived: "Arhivirano" };
  var OCAT = {
    posao: ["Poslovi", "#5b45c7"], klijent: ["Klijenti", "#c2410c"], trend: ["Trendovi", "#2f5fd0"],
    biznis: ["Biznis ideje", "#9d4edd"], ucenje: ["Učenje", "#2c7a4b"],
  };
  var OSTAT = { nova: ["Nova", "st-doing"], sacuvana: ["Sačuvana", "st-todo"], uradu: ["U radu", "st-wait"], odbacena: ["Odbačena", "st-block"] };
  var PALETTE = ["#e07a2f", "#2c7a4b", "#b7791f", "#2f5fd0", "#c2410c", "#5b45c7", "#0f766e", "#9d4edd", "#6b6a65"];

  function cfgUsers(cfg) {
    var u = (cfg && cfg.userAssignees) || ["user", "vladan"];
    return u.map(function (x) { return String(x).toLowerCase(); });
  }
  function isUserTask(t, cfg) { return !!t.assignee && cfgUsers(cfg).indexOf(String(t.assignee).toLowerCase()) !== -1; }

  function laneOf(t, cfg) {
    var s = t.status;
    if (s === "done") return "done";
    if (s === "archived") return null;
    if (s === "review" || isUserTask(t, cfg)) return "wait";
    if (s === "running") return "doing";
    return "todo";
  }
  /** Hermes priority is a plain int (higher = more important). Boards use either a small scale (0–3)
   *  or a 0–100 scale (e.g. 30/50/70/90), so both are mapped to 4 levels. */
  function prioLevel(p) {
    var n = Number(p) || 0;
    if (n > 5) return n >= 80 ? 4 : n >= 60 ? 3 : n >= 40 ? 2 : 1;
    return n >= 3 ? 4 : n === 2 ? 3 : n === 1 ? 2 : 1;
  }
  var PRIO_LABEL = { 4: "Hitno", 3: "Visok", 2: "Srednji", 1: "Nizak" };

  function agentInfo(name, cfg) {
    var a = (cfg && cfg.agents && cfg.agents[name]) || {};
    var keys = Object.keys((cfg && cfg.agents) || {});
    var idx = keys.indexOf(name);
    var hash = 0; for (var i = 0; i < String(name).length; i++) hash = (hash * 31 + String(name).charCodeAt(i)) >>> 0;
    return {
      id: name,
      label: a.label || name,
      role: a.role || "",
      model: a.model || "",
      color: a.color || PALETTE[(idx >= 0 ? idx : hash) % PALETTE.length],
      inactive: a.active === false,
    };
  }

  function toDate(v) {
    if (v === null || v === undefined || v === "") return null;
    if (typeof v === "number") return new Date(v < 1e12 ? v * 1000 : v);
    var d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
  }
  var MONTHS = ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "avg", "sep", "okt", "nov", "dec"];
  function fmtDate(v, withTime) {
    var d = toDate(v);
    if (!d) return typeof v === "string" ? v : "";
    var s = d.getDate() + ". " + MONTHS[d.getMonth()];
    if (withTime) s += " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    return s;
  }
  var DAYS = ["Nedjelja", "Ponedjeljak", "Utorak", "Srijeda", "Četvrtak", "Petak", "Subota"];
  var MONTHS_LONG = ["januar", "februar", "mart", "april", "maj", "jun", "jul", "avgust", "septembar", "oktobar", "novembar", "decembar"];

  /** Minimal, safe Markdown: input is HTML-escaped first, so only the tags added here can appear. */
  function mdToHtml(src) {
    var esc = String(src || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    var inline = function (s) {
      return s.replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/(^|\W)\*([^*]+)\*(?=\W|$)/g, "$1<i>$2</i>");
    };
    var out = [], list = false, code = false, buf = [];
    var flushP = function () { if (buf.length) { out.push("<p>" + inline(buf.join(" ")) + "</p>"); buf = []; } };
    esc.split(/\r?\n/).forEach(function (line) {
      if (/^```/.test(line)) { flushP(); if (list) { out.push("</ul>"); list = false; } out.push(code ? "</pre>" : "<pre>"); code = !code; return; }
      if (code) { out.push(line + "\n"); return; }
      var m;
      if ((m = line.match(/^(#{1,4})\s+(.*)$/))) { flushP(); if (list) { out.push("</ul>"); list = false; } out.push("<h4>" + inline(m[2]) + "</h4>"); return; }
      if ((m = line.match(/^\s*[-*]\s+(.*)$/))) { flushP(); if (!list) { out.push("<ul>"); list = true; } out.push("<li>" + inline(m[1]) + "</li>"); return; }
      if (!line.trim()) { flushP(); if (list) { out.push("</ul>"); list = false; } return; }
      if (list) { out.push("</ul>"); list = false; }
      buf.push(line.trim());
    });
    flushP(); if (list) out.push("</ul>"); if (code) out.push("</pre>");
    return out.join("");
  }

  // ---------------------------------------------------------------------------
  // Small UI pieces
  // ---------------------------------------------------------------------------
  function Prio(props) {
    var lvl = prioLevel(props.p);
    return h("span", { className: "prio" + (lvl === 4 ? " urgent" : ""), title: PRIO_LABEL[lvl] },
      [1, 2, 3, 4].map(function (i) { return h("span", { key: i, className: i <= lvl ? "on" : "", style: { height: 3 + i * 2 + "px" } }); }));
  }
  function LanePill(props) { var l = LANE[props.lane]; return h("span", { className: "pill " + l[2] }, l[1]); }
  function StatusPill(props) {
    var s = props.status;
    var cls = s === "done" ? "st-done" : s === "running" ? "st-doing" : s === "blocked" ? "st-block" : s === "review" ? "st-wait" : "st-todo";
    return h("span", { className: "pill " + cls }, STATUS_LABEL[s] || s);
  }
  function Who(props) {
    var t = props.task, ctx = props.ctx;
    if (!t.assignee) return h("span", { className: "pill who-agent" }, "nedodijeljeno");
    if (isUserTask(t, ctx.cfg)) return h("span", { className: "pill who-user" }, "Ti");
    var a = agentInfo(t.assignee, ctx.cfg);
    return h("span", {
      className: "pill who-agent", role: "link", tabIndex: 0, title: a.label,
      onClick: function (e) { e.stopPropagation(); ctx.go("agent", t.assignee); },
      onKeyDown: function (e) { if (e.key === "Enter") { e.stopPropagation(); ctx.go("agent", t.assignee); } },
    }, h("span", { className: "dot", style: { background: a.color } }), a.label.split(" ")[0]);
  }
  function Fit(props) {
    var f = Math.max(0, Math.min(100, Math.round(Number(props.fit) || 0)));
    return h("span", { className: "fit", title: "Uklapanje " + f + "/100" },
      h("span", { className: "bar" }, h("div", { style: { width: f + "%", background: f >= 75 ? "var(--p-done)" : f >= 60 ? "var(--p-wait)" : "var(--p-faint)" } })), f);
  }
  function Crumbs(props) {
    var items = props.items;
    return h("div", { className: "top" },
      h("div", { className: "crumbs" }, items.map(function (it, i) {
        var last = i === items.length - 1;
        return h(Fragment, { key: i },
          last ? h("b", null, it[0]) : h("a", { onClick: it[1] }, it[0]),
          last ? null : h("span", { "aria-hidden": true }, "›"));
      })),
      h("div", { className: "sp" }),
      props.right || null);
  }
  var CHECKIN_LABEL = { complete: ["Kompletan", "st-done"], partial: ["Djelimičan", "st-wait"], pending: ["Čeka odgovore", "st-todo"], no_data: ["Nema podataka", "st-todo"] };
  function CheckinPill(props) { var c = CHECKIN_LABEL[props.status] || [props.status, "st-todo"]; return h("span", { className: "pill " + c[1] }, c[0]); }
  var CHECKIN_QUESTIONS = ["Šta si danas završio?", "Šta si naučio?", "Koliko si vremena radio?", "Šta ti je predstavljalo problem?", "Jesi li kontaktirao klijente ili se prijavio za posao?", "Šta želiš da nastaviš sjutra?"];
  var PROJECT_STATUS = { needs_input: ["Čeka tvoj unos", "st-wait"], historical_local: ["Arhiva", "st-todo"], not_started: ["Nije započet", "st-todo"], assumption: ["Pretpostavka", "st-todo"], active: ["Aktivan", "st-doing"], done: ["Završen", "st-done"] };
  function Pill(props) { var map = props.map || {}; var c = map[props.status] || [props.status, "st-todo"]; return h("span", { className: "pill " + c[1] }, c[0]); }

  function Empty(props) { return h("div", { className: "empty" }, props.children); }
  function ErrorBox(props) { return props.error ? h("div", { className: "err" }, props.error) : null; }

  function TaskCard(props) {
    var t = props.task, ctx = props.ctx;
    return h("button", { className: "tcard", onClick: function () { ctx.go("task", t.id); } },
      h("div", { className: "tt" }, t.status === "blocked" ? h("span", { className: "tag warn", style: { marginRight: 6 } }, "blokirano") : null, t.title),
      h("div", { className: "meta" }, h(Prio, { p: t.priority }), h(Who, { task: t, ctx: ctx }), h("span", { className: "id" }, String(t.id).slice(0, 10))));
  }

  function Lanes(props) {
    var ctx = props.ctx, limit = props.limit || 0;
    return h("div", null, LANES.map(function (l) {
      var items = props.tasks.filter(function (t) { return t._lane === l[0]; });
      var shown = limit ? items.slice(0, limit) : items;
      return h("div", { className: "lane", key: l[0] },
        h("div", { className: "lane-h" }, h(LanePill, { lane: l[0] }), h("span", { className: "label" }, items.length + " zadataka")),
        h("div", { className: "lane-cards" },
          shown.length ? shown.map(function (t) { return h(TaskCard, { key: t.id, task: t, ctx: ctx }); }) : h(Empty, null, "Prazno"),
          items.length > shown.length ? h("button", { className: "more", onClick: function () { ctx.go("tasks"); } }, "+ još " + (items.length - shown.length)) : null));
    }));
  }

  // ---------------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------------
  /** Registry entities ({id, status, version, data}) → flat objects the pages use; keeps the raw lists too. */
  function flatEntity(e) { return Object.assign({}, e.data || {}, { id: e.id, status: e.status, version: e.version, updated_at: e.updated_at }); }
  function normalizeSummary(s) {
    s = s || {};
    return {
      raw: s,
      config: s.config || {},
      registryError: s.registryError || "",
      writerSupportsStatus: !!s.writerSupportsStatus,
      goals: (s.goals || []).map(flatEntity),
      projects: (s.projects || []).map(flatEntity),
      decisions: (s.decisions || []).map(flatEntity),
      policy: ((s.policys || [])[0] || null) ? flatEntity(s.policys[0]) : null,
      opportunities: (s.opportunitys || []).map(flatEntity),
      suggestions: (s.suggestions || []).map(flatEntity),
      docs: (s.documents || []).map(function (e) { var d = flatEntity(e); d.date = d.date || e.updated_at; d.type = d.type || "Dokument"; d.title = d.title || e.id; return d; }),
      daily: s.daily || null,
      checkins: s.checkins || [],
      profile: s.profile || null,
    };
  }

  function useData() {
    var s = useState({ loading: true, board: null, boards: [], pai: null, boardErr: "", paiErr: "", at: null });
    var state = s[0], setState = s[1];
    var load = useCallback(async function () {
      var pai = null, paiErr = "";
      try { pai = normalizeSummary(await getJSON(PAI + "/summary")); }
      catch (e) { paiErr = "pai-os API nije dostupan (" + errText(e) + "). Restartuj `hermes dashboard` posle instalacije."; }
      if (!BOARD && pai && pai.config && pai.config.defaultBoard) BOARD = String(pai.config.defaultBoard);
      var r = await Promise.allSettled([getJSON(kb("/board")), getJSON(KANBAN + "/boards")]);
      var boardsRaw = r[1].status === "fulfilled" ? r[1].value : [];
      var boards = Array.isArray(boardsRaw) ? boardsRaw : (boardsRaw && (boardsRaw.boards || boardsRaw.items)) || [];
      setState({
        loading: false,
        board: r[0].status === "fulfilled" ? r[0].value : null,
        boards: boards.map(function (b) { return typeof b === "string" ? { slug: b, name: b } : b; }).filter(function (b) { return b && b.slug && !b.archived; }),
        pai: pai,
        boardErr: r[0].status === "rejected" ? "Kanban API nije dostupan (" + errText(r[0].reason) + "). Provjeri da je `hermes kanban init` urađen." : "",
        paiErr: paiErr,
        at: new Date(),
      });
    }, []);
    useEffect(function () {
      load();
      var id = setInterval(load, REFRESH_MS);
      return function () { clearInterval(id); };
    }, [load]);
    return [state, load];
  }

  function flattenTasks(board, cfg) {
    if (!board || !Array.isArray(board.columns)) return [];
    var out = [];
    board.columns.forEach(function (col) {
      (col.tasks || []).forEach(function (t) {
        var task = Object.assign({}, t);
        if (!task.status) task.status = col.name;
        task._lane = laneOf(task, cfg);
        if (task._lane) out.push(task);
      });
    });
    out.sort(function (a, b) { return (Number(b.priority) || 0) - (Number(a.priority) || 0); });
    return out;
  }

  // ---------------------------------------------------------------------------
  // Pages
  // ---------------------------------------------------------------------------
  function HomePage(props) {
    var ctx = props.ctx, tasks = ctx.tasks;
    var daily = (ctx.pai && ctx.pai.daily) || {};
    var plan = daily.plan, next = daily.next_step;
    var priorities = (plan && plan.data && Array.isArray(plan.data.priorities)) ? plan.data.priorities : [];
    var planStale = plan && daily.today && plan.day !== daily.today;
    var lastCheckin = ((ctx.pai && ctx.pai.checkins) || [])[0];
    var wait = tasks.filter(function (t) { return t._lane === "wait"; });
    var opps = (ctx.pai && ctx.pai.opportunities) || [];
    var sugg = ((ctx.pai && ctx.pai.suggestions) || []).filter(function (x) { return (x.status || "nova") === "nova"; });
    var docs = (ctx.pai && ctx.pai.docs) || [];
    var now = new Date();
    var name = (ctx.cfg && ctx.cfg.userName) || "";
    var hour = now.getHours();
    var greet = hour < 12 ? "Dobro jutro" : hour < 18 ? "Dobar dan" : "Dobro veče";
    var recent = tasks.filter(function (t) { return t.latest_summary && t.assignee && !isUserTask(t, ctx.cfg); }).slice(0, 6);

    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled"]] }),
      h("h1", null, greet + (name ? ", " + name : "")),
      h("p", { className: "sub" }, DAYS[now.getDay()] + ", " + now.getDate() + ". " + MONTHS_LONG[now.getMonth()]),
      h("div", { className: "grid g3" },
        h("div", { className: "card" },
          h("div", { className: "card-h" }, h("h2", null, "Plan dana"),
            plan ? h("span", { className: "label" }, planStale ? "plan od " + fmtDate(plan.day) : (plan.state === "chat" ? "napravljen u razgovoru" : (plan.delivery === "sent" ? "poslat 10:30" : "jutarnji plan"))) : null),
          priorities.length ? priorities.slice(0, 3).map(function (p, i) {
            return h("div", { key: i, style: { padding: "6px 0", borderTop: i ? "1px solid var(--p-line)" : "0" } },
              h("div", { style: { display: "flex", gap: 8, alignItems: "baseline" } },
                h("span", { className: "pill " + ["st-doing", "st-done", "st-wait"][i % 3] }, (p.minutes ? p.minutes + " min" : "") + (p.category ? " · " + p.category : "")),
                p.window ? h("span", { className: "label" }, p.window) : null),
              h("div", { style: { fontSize: 13, marginTop: 3, lineHeight: 1.35 } }, p.title),
              p.why ? h("div", { className: "label" }, p.why) : null);
          }) : h(Empty, null, daily.day_status === "off" ? "Danas je pauza." : plan ? "Plan nema prioritete." : "Plan pravi Chief kad mu javiš da krećeš.")),
        h("div", { className: "card" },
          h("div", { className: "card-h" }, h("h2", null, "Naredni korak"), next ? h("span", { className: "label" }, "17:00" + (next.day !== daily.today ? " · " + fmtDate(next.day) : "")) : null),
          next && next.data && next.data.text ? h("div", { style: { fontSize: 13 } }, next.data.text) : h(Empty, null, "Još nema koraka za 17:00."),
          h("div", { className: "card-h", style: { margin: "14px 0 6px" } }, h("h2", null, "Check-in"), h("button", { className: "more", onClick: function () { ctx.go("checkins"); } }, "Svi →")),
          lastCheckin ? h("button", { className: "row click", style: { padding: "4px" }, onClick: function () { ctx.go("checkins"); } },
            h("span", { className: "t" }, fmtDate(lastCheckin.day)), h(CheckinPill, { status: lastCheckin.status }),
            h("span", { className: "label" }, Object.keys(lastCheckin.answers || {}).length + "/6")) : h(Empty, null, "Nema check-in zapisa.")),
        h("div", { className: "card warn" },
          h("div", { className: "card-h" }, h("h2", { style: { color: "var(--p-wait)" } }, "Čeka tebe"),
            h("button", { className: "more", onClick: function () { ctx.go("inbox"); } }, "Sve (" + wait.length + ") →")),
          wait.length ? wait.slice(0, 4).map(function (t) {
            return h("button", { key: t.id, className: "row click", style: { padding: "6px 4px", alignItems: "flex-start" }, onClick: function () { ctx.go("task", t.id); } },
              h("div", { style: { minWidth: 0 } }, h("div", { className: "t" }, t.title), t.block_reason || t.latest_summary ? h("div", { className: "label" }, "→ " + String(t.block_reason || t.latest_summary).slice(0, 90)) : null));
          }) : h(Empty, null, "Ništa ne čeka na tebe."))),

      h("div", { className: "card", style: { marginTop: 14 } },
        h("div", { className: "card-h" }, h("h2", null, "Tabla"),
          h("div", { className: "legend" }, h("span", null, h(Prio, { p: 2 }), " prioritet"), h("button", { className: "more", onClick: function () { ctx.go("tasks"); } }, "Otvori sve →"))),
        h(Lanes, { tasks: tasks, ctx: ctx, limit: 6 })),

      h("div", { className: "card", style: { marginTop: 14 } },
        h("div", { className: "card-h" }, h("h2", null, "Nove prilike"), h("button", { className: "more", onClick: function () { ctx.go("opps"); } }, "Sve prilike →")),
        h("div", { className: "ogrid" }, Object.keys(OCAT).map(function (k) {
          var fresh = opps.filter(function (o) { return o.cat === k && (o.status || "nova") === "nova"; }).sort(function (a, b) { return (b.fit || 0) - (a.fit || 0); });
          var best = fresh[0];
          return h("button", { key: k, className: "ocat", onClick: function () { best ? ctx.go("opp", best.id) : ctx.go("opps", k); } },
            h("div", { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--p-muted)" } },
              h("span", { className: "dot", style: { background: OCAT[k][1] } }), OCAT[k][0], h("span", { style: { marginLeft: "auto", fontWeight: 600, color: "var(--p-text)" } }, fresh.length)),
            h("div", { style: { fontSize: 13, marginTop: 6, lineHeight: 1.35 } }, best ? best.title : h("span", { className: "label" }, "Ništa novo")));
        }))),

      h("div", { className: "grid g2", style: { marginTop: 14 } },
        h("div", { className: "card" },
          h("div", { className: "card-h" }, h("h2", null, "Šta su agenti radili"), h("span", { className: "label" }, "posljednji sažeci")),
          recent.length ? recent.map(function (t) {
            var a = agentInfo(t.assignee, ctx.cfg);
            return h("button", { key: t.id, className: "row click", onClick: function () { ctx.go("task", t.id); } },
              h("span", { className: "dot", style: { background: a.color } }),
              h("span", { className: "t" }, h("b", { style: { fontWeight: 500 } }, a.label + ": "), String(t.latest_summary)));
          }) : h(Empty, null, "Agenti još nijesu ostavili sažetke.")),
        h("div", { className: "card" },
          h("div", { className: "card-h" }, h("h2", null, "Prijedlozi"), h("button", { className: "more", onClick: function () { ctx.go("sugg"); } }, "Svi →")),
          sugg.length ? sugg.slice(0, 2).map(function (s) {
            return h("button", { key: s.id, className: "row click", style: { alignItems: "flex-start" }, onClick: function () { ctx.go("sugg"); } },
              h("div", { style: { minWidth: 0 } }, h("div", null, s.title), h("div", { className: "label" }, s.why)));
          }) : h(Empty, null, "Nema novih prijedloga."),
          h("div", { className: "card-h", style: { margin: "12px 0 4px" } }, h("h2", null, "Novi dokumenti"), h("button", { className: "more", onClick: function () { ctx.go("docs"); } }, "Svi →")),
          docs.length ? docs.slice(0, 3).map(function (d) {
            return h("button", { key: d.id, className: "row click", onClick: function () { ctx.go("doc", d.id); } }, h("span", { className: "tag" }, d.type), h("span", { className: "t" }, d.title));
          }) : h(Empty, null, "Još nema dokumenata."))));
  }

  function TasksPage(props) {
    var ctx = props.ctx;
    var fs = useState({ who: "all", view: "board", agent: "all" });
    var f = fs[0], setF = fs[1];
    var agents = Array.from(new Set(ctx.tasks.map(function (t) { return t.assignee; }).filter(function (a) { return a && !cfgUsers(ctx.cfg).includes(String(a).toLowerCase()); })));
    var list = ctx.tasks.filter(function (t) {
      var user = isUserTask(t, ctx.cfg);
      return (f.who === "all" || (f.who === "user" ? user : !user)) && (f.agent === "all" || t.assignee === f.agent);
    });
    var chip = function (key, val, label) { return h("button", { key: key + val, className: "chip" + (f[key] === val ? " on" : ""), onClick: function () { var n = Object.assign({}, f); n[key] = val; setF(n); } }, label); };
    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Zadaci"]] }),
      h("h1", null, "Zadaci"), h("p", { className: "sub" }, list.length + " od " + ctx.tasks.length + " zadataka"),
      h("div", { className: "toolbar" },
        h("div", { className: "seg" },
          h("button", { className: f.view === "board" ? "on" : "", onClick: function () { setF(Object.assign({}, f, { view: "board" })); } }, "Tabla"),
          h("button", { className: f.view === "list" ? "on" : "", onClick: function () { setF(Object.assign({}, f, { view: "list" })); } }, "Lista")),
        h("div", { className: "chips" }, chip("who", "all", "Svi"), chip("who", "user", "Moji"), chip("who", "agent", "Agenti")),
        agents.length ? h("div", { className: "chips" }, chip("agent", "all", "Svi agenti"), agents.map(function (a) { return chip("agent", a, agentInfo(a, ctx.cfg).label); })) : null),
      h("div", { className: "card" },
        !list.length ? h(Empty, null, "Nema zadataka za ovaj filter.") :
          f.view === "board" ? h(Lanes, { tasks: list, ctx: ctx }) :
            list.map(function (t) {
              return h("button", { key: t.id, className: "row click", onClick: function () { ctx.go("task", t.id); } },
                h(Prio, { p: t.priority }), h("span", { className: "label mono", style: { width: 90, flex: "none", overflow: "hidden", textOverflow: "ellipsis" } }, t.id),
                h("span", { className: "t" }, t.title), h(Who, { task: t, ctx: ctx }), h(LanePill, { lane: t._lane }));
            })));
  }

  function InboxPage(props) {
    var ctx = props.ctx;
    var wait = ctx.tasks.filter(function (t) { return t._lane === "wait"; });
    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Čeka tebe"]] }),
      h("h1", null, "Čeka tebe"), h("p", { className: "sub" }, "Zadaci dodijeljeni tebi i rezultati agenata koji čekaju tvoj pregled. Otvori zadatak da odobriš ili odgovoriš."),
      h("div", { className: "card" }, wait.length ? wait.map(function (t) {
        return h("button", { key: t.id, className: "row click", style: { alignItems: "flex-start", padding: "12px 6px" }, onClick: function () { ctx.go("task", t.id); } },
          h("span", { className: "ico", style: { background: "var(--p-wait-bg)", color: "var(--p-wait)" } }, t.status === "review" ? "✓" : "?"),
          h("div", { style: { minWidth: 0, flex: 1 } },
            h("div", { style: { fontWeight: 500 } }, t.title),
            h("div", { className: "label" }, (t.status === "review" ? "Agent traži pregled" : "Dodijeljeno tebi") + (t.block_reason ? " · " + t.block_reason : t.latest_summary ? " · " + String(t.latest_summary).slice(0, 120) : ""))),
          h(StatusPill, { status: t.status }));
      }) : h(Empty, null, "Ništa ne čeka na tebe.")));
  }

  function TaskPage(props) {
    var ctx = props.ctx, id = props.id;
    var ds = useState({ loading: true, data: null, error: "" });
    var d = ds[0], setD = ds[1];
    var ms = useState({ mode: "", text: "", busy: false, error: "", ok: "" });
    var m = ms[0], setM = ms[1];
    var load = useCallback(function () {
      getJSON(kb("/tasks/" + encodeURIComponent(id))).then(function (data) { setD({ loading: false, data: data, error: "" }); })
        .catch(function (e) { setD({ loading: false, data: null, error: "Zadatak nije učitan: " + errText(e) }); });
    }, [id]);
    useEffect(load, [load]);

    var listed = ctx.tasks.find(function (t) { return String(t.id) === String(id); });
    var task = (d.data && d.data.task) || listed;
    if (d.loading && !task) return h(Empty, null, "Učitavam…");
    if (!task) return h(Fragment, null, h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Zadaci", function () { ctx.go("tasks"); }], [String(id)]] }), h(ErrorBox, { error: d.error || "Zadatak nije pronađen." }));
    var lane = laneOf(task, ctx.cfg);
    var comments = (d.data && d.data.comments) || [];
    var events = ((d.data && d.data.events) || []).slice().sort(function (a, b) { return (toDate(b.created_at) || 0) - (toDate(a.created_at) || 0); });
    var links = (d.data && d.data.links) || {};
    var linkTasks = (d.data && d.data.link_tasks) || [];
    var runs = (d.data && d.data.runs) || [];
    var docs = ((ctx.pai && ctx.pai.docs) || []).filter(function (x) { return String(x.task) === String(task.id); });
    var userName = cfgUsers(ctx.cfg)[0];

    async function act(kind) {
      setM(Object.assign({}, m, { busy: true, error: "", ok: "" }));
      try {
        var base = "/tasks/" + encodeURIComponent(task.id);
        if (kind === "approve") {
          await sendJSON("POST", kb(base + "/comments"), { body: "ODOBRAVAM" + (m.text.trim() ? "\n\n" + m.text.trim() : ""), author: userName });
          await sendJSON("PATCH", kb(base), { status: "done" });
        } else if (kind === "answer") {
          if (!m.text.trim()) { setM(Object.assign({}, m, { error: "Upiši odgovor prije slanja." })); return; }
          await sendJSON("POST", kb(base + "/comments"), { body: m.text.trim(), author: userName });
          await sendJSON("PATCH", kb(base), { status: "done" });
        } else if (kind === "changes") {
          if (!m.text.trim()) { setM(Object.assign({}, m, { error: "Napiši šta treba promijeniti." })); return; }
          await sendJSON("POST", kb(base + "/comments"), { body: "IZMJENE: " + m.text.trim(), author: userName });
          await sendJSON("PATCH", kb(base), { status: "ready" });
        } else if (kind === "comment") {
          if (!m.text.trim()) { setM(Object.assign({}, m, { error: "Komentar je prazan." })); return; }
          await sendJSON("POST", kb(base + "/comments"), { body: m.text.trim(), author: userName });
        }
        setM({ mode: "", text: "", busy: false, error: "", ok: kind === "comment" ? "Komentar dodat." : "Sačuvano." });
        load(); ctx.reload();
      } catch (e) {
        setM(Object.assign({}, m, { busy: false, error: "Nije uspjelo: " + errText(e) }));
      }
    }

    var actionLabel = { approve: "Odobri", answer: "Pošalji odgovor", changes: "Vrati na doradu", comment: "Dodaj komentar" };
    var actionHelp = {
      approve: "Dodaje komentar „ODOBRAVAM“ i označava zadatak kao završen.",
      answer: "Tvoj odgovor ide kao komentar, a zadatak se označava kao završen.",
      changes: "Komentar sa izmjenama ide agentu, a zadatak se vraća u „Spremno“.",
      comment: "Komentar vide agent i Chief.",
    };

    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Zadaci", function () { ctx.go("tasks"); }], [String(task.id)]] }),
      h(ErrorBox, { error: d.error }),
      h("div", { className: "detail" },
        h("div", null,
          h("h1", null, task.title),
          h("p", { className: "sub" }, STATUS_LABEL[task.status] || task.status, task.tenant ? " · " + task.tenant : ""),
          lane === "wait" ? h("div", { className: "card warn", style: { background: "var(--p-wait-bg)", marginBottom: 16 } },
            h("div", { style: { fontWeight: 600, color: "var(--p-wait)" } }, task.status === "review" ? "Agent traži tvoj pregled" : "Ovo čeka tebe"),
            task.block_reason ? h("div", { style: { color: "var(--p-wait)", fontSize: 13, margin: "2px 0 0" } }, task.block_reason) : null,
            h("div", { style: { display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" } },
              h("button", { className: "btn pri", onClick: function () { setM(Object.assign({}, m, { mode: "approve", error: "" })); } }, "Odobri"),
              h("button", { className: "btn", onClick: function () { setM(Object.assign({}, m, { mode: "answer", error: "" })); } }, "Odgovori"),
              task.status === "review" ? h("button", { className: "btn", onClick: function () { setM(Object.assign({}, m, { mode: "changes", error: "" })); } }, "Traži izmjene") : null)) : null,
          m.mode ? h("div", { className: "confirm" },
            h("div", null, actionHelp[m.mode]),
            h("textarea", { value: m.text, placeholder: m.mode === "approve" ? "Napomena (opciono)" : "Upiši tekst…", onChange: function (e) { setM(Object.assign({}, m, { text: e.target.value, error: "" })); } }),
            m.error ? h("div", { style: { color: "var(--p-block)", fontSize: 13, marginBottom: 8 } }, m.error) : null,
            h("div", { style: { display: "flex", gap: 8 } },
              h("button", { className: "btn pri", disabled: m.busy, onClick: function () { act(m.mode); } }, m.busy ? "Šaljem…" : actionLabel[m.mode]),
              h("button", { className: "btn", disabled: m.busy, onClick: function () { setM({ mode: "", text: "", busy: false, error: "", ok: "" }); } }, "Otkaži"))) : null,
          m.ok ? h("div", { className: "label", style: { color: "var(--p-done)", marginTop: 8 } }, m.ok) : null,

          h("div", { className: "section" }, h("h3", null, "Opis"),
            task.body ? h("div", { className: "md", dangerouslySetInnerHTML: { __html: mdToHtml(task.body) } }) : h(Empty, null, "Bez opisa.")),
          task.latest_summary || task.summary ? h("div", { className: "section" }, h("h3", null, "Posljednji sažetak agenta"), h("div", null, task.summary || task.latest_summary)) : null,
          task.result ? h("div", { className: "section" }, h("h3", null, "Rezultat"), h("div", { className: "md", dangerouslySetInnerHTML: { __html: mdToHtml(typeof task.result === "string" ? task.result : JSON.stringify(task.result, null, 2)) } })) : null,
          linkTasks.length ? h("div", { className: "section" }, h("h3", null, "Povezani zadaci"),
            linkTasks.map(function (lt) {
              var parent = (links.parents || []).map(String).indexOf(String(lt.id)) !== -1;
              return h("button", { key: lt.id, className: "row click", onClick: function () { ctx.go("task", lt.id); } },
                h("span", { className: "tag" }, parent ? "zavisi od" : "otključava"), h("span", { className: "t" }, lt.title), h(StatusPill, { status: lt.status }));
            })) : null,
          docs.length ? h("div", { className: "section" }, h("h3", null, "Dokumenti"),
            docs.map(function (x) { return h("button", { key: x.id, className: "row click", onClick: function () { ctx.go("doc", x.id); } }, h("span", { className: "tag" }, x.type), h("span", { className: "t" }, x.title)); })) : null,
          h("div", { className: "section" }, h("h3", null, "Komentari"),
            comments.length ? h("div", { className: "tl" }, comments.map(function (c, i) {
              var mine = cfgUsers(ctx.cfg).indexOf(String(c.author || "").toLowerCase()) !== -1 || c.author === "dashboard";
              return h("div", { key: c.id || i, className: "ev " + (mine ? "user" : "agent") },
                h("div", { className: "when" }, (c.author || "?") + " · " + fmtDate(c.created_at, true)), h("div", { className: "nest" }, c.body));
            })) : h(Empty, null, "Nema komentara."),
            !m.mode ? h("button", { className: "btn", style: { marginTop: 6 }, onClick: function () { setM(Object.assign({}, m, { mode: "comment", error: "", ok: "" })); } }, "Dodaj komentar") : null),
          h("div", { className: "section" }, h("h3", null, "Aktivnost"),
            events.length ? h("div", { className: "tl" }, events.slice(0, 40).map(function (e, i) {
              var payload = e.payload && typeof e.payload === "object" ? Object.keys(e.payload).slice(0, 4).map(function (k) { return k + ": " + (typeof e.payload[k] === "object" ? JSON.stringify(e.payload[k]) : e.payload[k]); }).join("\n") : (e.payload || "");
              return h("div", { key: e.id || i, className: "ev agent" }, h("div", { className: "when" }, fmtDate(e.created_at, true)), h("div", { className: "what" }, e.kind), payload ? h("div", { className: "nest" }, String(payload).slice(0, 400)) : null);
            })) : h(Empty, null, d.loading ? "Učitavam…" : "Još nema aktivnosti."))),
        h("div", null, h("div", { className: "card" },
          h("div", { className: "prop" }, h("span", { className: "k" }, "Status"), h("span", null, h(StatusPill, { status: task.status }))),
          h("div", { className: "prop" }, h("span", { className: "k" }, "Prioritet"), h("span", null, h(Prio, { p: task.priority }), " ", PRIO_LABEL[prioLevel(task.priority)])),
          h("div", { className: "prop" }, h("span", { className: "k" }, "Radi"), h("span", null, h(Who, { task: task, ctx: ctx }))),
          runs.length ? h("div", { className: "prop" }, h("span", { className: "k" }, "Pokušaji"), h("span", null, runs.length)) : null,
          task.created_at ? h("div", { className: "prop" }, h("span", { className: "k" }, "Kreiran"), h("span", null, fmtDate(task.created_at, true))) : null,
          h("div", { className: "prop" }, h("span", { className: "k" }, "ID"), h("span", { className: "mono", style: { wordBreak: "break-all" } }, task.id))))));
  }

  function AgentPage(props) {
    var ctx = props.ctx, id = props.id;
    var a = agentInfo(id, ctx.cfg);
    var ts = useState("activity"); var tab = ts[0], setTab = ts[1];
    var mine = ctx.tasks.filter(function (t) { return t.assignee === id; });
    var docs = ((ctx.pai && ctx.pai.docs) || []).filter(function (x) { return x.agent === id; });
    var opps = ((ctx.pai && ctx.pai.opportunities) || []).filter(function (x) { return x.agent === id; });
    var ds = useState({ loading: true, events: [], inputs: [] }); var d = ds[0], setD = ds[1];
    var idsKey = mine.map(function (t) { return t.id; }).slice(0, 15).join(",");
    useEffect(function () {
      var ids = idsKey ? idsKey.split(",") : [];
      if (!ids.length) { setD({ loading: false, events: [], inputs: [] }); return; }
      Promise.allSettled(ids.map(function (tid) { return getJSON(kb("/tasks/" + encodeURIComponent(tid))); })).then(function (rs) {
        var events = [], inputs = [];
        rs.forEach(function (r, i) {
          if (r.status !== "fulfilled") return;
          var t = (r.value && r.value.task) || { id: ids[i], title: ids[i] };
          (r.value.events || []).forEach(function (e) { events.push(Object.assign({ _task: t }, e)); });
          (r.value.comments || []).forEach(function (c) { if (c.author !== id) inputs.push(Object.assign({ _task: t }, c)); });
        });
        var byTime = function (x, y) { return (toDate(y.created_at) || 0) - (toDate(x.created_at) || 0); };
        setD({ loading: false, events: events.sort(byTime).slice(0, 60), inputs: inputs.sort(byTime) });
      });
    }, [idsKey]);

    var tabBtn = function (k, l) { return h("button", { key: k, className: tab === k ? "on" : "", onClick: function () { setTab(k); } }, l); };
    var body;
    if (tab === "activity") body = d.events.length ? h("div", { className: "tl" }, d.events.map(function (e, i) {
      return h("div", { key: i, className: "ev agent" }, h("div", { className: "when" }, fmtDate(e.created_at, true)),
        h("div", { className: "what" }, e.kind, " · ", h("a", { onClick: function () { ctx.go("task", e._task.id); }, style: { color: "var(--p-accent)" } }, e._task.title)));
    })) : h(Empty, null, d.loading ? "Učitavam…" : "Agent još nije radio.");
    if (tab === "inputs") body = d.inputs.length ? d.inputs.map(function (c, i) {
      return h("button", { key: i, className: "row click", style: { alignItems: "flex-start" }, onClick: function () { ctx.go("task", c._task.id); } },
        h("span", { className: "pill who-user" }, c.author || "?"), h("div", { style: { minWidth: 0, flex: 1 } }, h("div", null, c.body), h("div", { className: "label" }, c._task.title)), h("span", { className: "label" }, fmtDate(c.created_at, true)));
    }) : h(Empty, null, d.loading ? "Učitavam…" : "Još mu ništa nijesi poslao kroz komentare.");
    if (tab === "tasks") body = mine.length ? mine.map(function (t) {
      return h("button", { key: t.id, className: "row click", onClick: function () { ctx.go("task", t.id); } }, h(Prio, { p: t.priority }), h("span", { className: "t" }, t.title), h(StatusPill, { status: t.status }));
    }) : h(Empty, null, "Nema zadataka.");
    if (tab === "results") body = (docs.length || opps.length) ? h(Fragment, null,
      docs.map(function (x) { return h("button", { key: x.id, className: "row click", onClick: function () { ctx.go("doc", x.id); } }, h("span", { className: "tag" }, x.type), h("span", { className: "t" }, x.title), h("span", { className: "label" }, fmtDate(x.date))); }),
      opps.map(function (o) { return h("button", { key: o.id, className: "row click", onClick: function () { ctx.go("opp", o.id); } }, h("span", { className: "tag" }, "Prilika"), h("span", { className: "t" }, o.title), h(Fit, { fit: o.fit })); }))
      : h(Empty, null, "Nema dokumenata ni prilika.");

    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Agenti"], [a.label]] }),
      h("div", { style: { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" } },
        h("span", { className: "ico", style: { background: a.color, color: "#fff", width: 40, height: 40, fontSize: 16, fontWeight: 600 } }, a.label.slice(0, 1).toUpperCase()),
        h("div", null, h("h1", { style: { margin: 0 } }, a.label), h("div", { className: "label" }, [a.role, a.model, "profil: " + id].filter(Boolean).join(" · "))),
        h("div", { className: "sp" }),
        h("span", { className: "pill " + (a.inactive ? "st-todo" : "st-done") }, a.inactive ? "neaktivan" : "aktivan")),
      h("div", { className: "grid g4", style: { marginTop: 16 } },
        h("div", { className: "stat" }, h("div", { className: "label" }, "Otvoreni zadaci"), h("div", { className: "n" }, mine.filter(function (t) { return t.status !== "done"; }).length)),
        h("div", { className: "stat" }, h("div", { className: "label" }, "Završeno"), h("div", { className: "n" }, mine.filter(function (t) { return t.status === "done"; }).length)),
        h("div", { className: "stat" }, h("div", { className: "label" }, "Dokumenti"), h("div", { className: "n" }, docs.length)),
        h("div", { className: "stat" }, h("div", { className: "label" }, "Prilike"), h("div", { className: "n" }, opps.length))),
      h("div", { className: "tabs" }, tabBtn("activity", "Aktivnost"), tabBtn("inputs", "Tvoji unosi"), tabBtn("tasks", "Zadaci"), tabBtn("results", "Rezultati")),
      h("div", { className: "card" }, body),
      h("p", { className: "label", style: { marginTop: 10 } }, "Aktivnost i unosi se čitaju iz posljednjih 15 zadataka ovog agenta. Podešavanja profila su u Hermes tabu za profile."));
  }

  function DocsPage(props) {
    var ctx = props.ctx;
    var docs = (ctx.pai && ctx.pai.docs) || [];
    var types = ["Svi"].concat(Array.from(new Set(docs.map(function (x) { return x.type; }))));
    var fs = useState("Svi"); var f = fs[0], setF = fs[1];
    var list = docs.filter(function (x) { return f === "Svi" || x.type === f; });
    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Briefovi i izvještaji"]] }),
      h("h1", null, "Briefovi i izvještaji"), h("p", { className: "sub" }, "Sve što su agenti napisali, najnovije prvo."),
      h("div", { className: "toolbar" }, h("div", { className: "chips" }, types.map(function (t) { return h("button", { key: t, className: "chip" + (f === t ? " on" : ""), onClick: function () { setF(t); } }, t); }))),
      h("div", { className: "card" }, list.length ? list.map(function (x) {
        var a = x.agent ? agentInfo(x.agent, ctx.cfg) : null;
        return h("button", { key: x.id, className: "row click", onClick: function () { ctx.go("doc", x.id); } },
          h("span", { className: "tag", style: { minWidth: 72, textAlign: "center" } }, x.type), h("span", { className: "t" }, x.title),
          a ? h("span", { className: "label" }, h("span", { className: "dot", style: { background: a.color } }), " ", a.label) : null,
          h("span", { className: "label", style: { width: 96, textAlign: "right" } }, fmtDate(x.date, true)));
      }) : h(Empty, null, "Još nema dokumenata u evidenciji. Chief ih upisuje kroz writer.")));
  }

  function GoalsPage(props) {
    var ctx = props.ctx;
    var goals = (ctx.pai && ctx.pai.goals) || [], projects = (ctx.pai && ctx.pai.projects) || [];
    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Ciljevi i projekti"]] }),
      h("h1", null, "Ciljevi i projekti"), h("p", { className: "sub" }, "Iz kanonske evidencije. Napredak se mijenja samo kroz Chiefov writer, nikad ručno ovdje."),
      h("div", { className: "card" },
        h("div", { className: "card-h" }, h("h2", null, "Ciljevi")),
        goals.length ? goals.map(function (g) {
          var target = Number(g.target_value) || 0, cur = Number(g.current_value) || 0;
          var pct = target ? Math.min(100, Math.round(cur / target * 100)) : 0;
          return h("div", { key: g.id, style: { padding: "8px 0", borderTop: "1px solid var(--p-line)" } },
            h("div", { style: { display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" } },
              h("span", { className: "label mono" }, g.id), h("b", { style: { fontWeight: 500 } }, g.title || g.id),
              g.metric_review === "needs_confirmation" ? h("span", { className: "tag warn" }, "metrika čeka potvrdu") : null,
              h("span", { className: "label", style: { marginLeft: "auto" } }, cur + " / " + target + (g.unit ? " " + g.unit : "") + (g.horizon ? " · " + ({ quarter: "kvartal", year: "godina", month: "mjesec", week: "sedmica" }[g.horizon] || g.horizon) : ""))),
            h("div", { className: "bar", style: { marginBottom: 0 } }, h("div", { style: { width: pct + "%", background: "var(--p-done)" } })));
        }) : h(Empty, null, "Nema ciljeva u evidenciji.")),
      h("div", { className: "card", style: { marginTop: 14 } },
        h("div", { className: "card-h" }, h("h2", null, "Projekti")),
        projects.length ? projects.map(function (p) {
          return h("button", { key: p.id, className: "row click", onClick: function () { ctx.go("project", p.id); } },
            h("span", { className: "label mono", style: { width: 60, flex: "none" } }, p.id), h("span", { className: "t" }, p.title || p.id), h(Pill, { status: p.status, map: PROJECT_STATUS }));
        }) : h(Empty, null, "Nema projekata u evidenciji.")));
  }

  function ProjectPage(props) {
    var ctx = props.ctx, id = props.id;
    var ds = useState({ loading: true, item: null, error: "" }); var d = ds[0], setD = ds[1];
    useEffect(function () {
      getJSON(PAI + "/entity/project/" + encodeURIComponent(id)).then(function (e) { setD({ loading: false, item: flatEntity(e), error: "" }); })
        .catch(function (e) { setD({ loading: false, item: null, error: "Projekat nije učitan: " + errText(e) }); });
    }, [id]);
    var p = d.item;
    var tasks = ctx.tasks.filter(function (t) { return (t.title || "").indexOf(id) !== -1 || (t.body || "").indexOf(id) !== -1; });
    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Ciljevi i projekti", function () { ctx.go("goals"); }], [id]] }),
      h(ErrorBox, { error: d.error }),
      d.loading ? h(Empty, null, "Učitavam…") : p ? h(Fragment, null,
        h("h1", null, p.title || p.id), h("p", { className: "sub" }, h(Pill, { status: p.status, map: PROJECT_STATUS }), " · verzija " + p.version + " · " + fmtDate(p.updated_at, true)),
        p.body ? h("div", { className: "card md", dangerouslySetInnerHTML: { __html: mdToHtml(p.body) } }) : h(Empty, null, "Bez opisa."),
        h("div", { className: "section" }, h("h3", null, "Zadaci koji pominju " + id),
          tasks.length ? h("div", { className: "card" }, tasks.map(function (t) { return h("button", { key: t.id, className: "row click", onClick: function () { ctx.go("task", t.id); } }, h(Prio, { p: t.priority }), h("span", { className: "t" }, t.title), h(StatusPill, { status: t.status })); }))
            : h(Empty, null, "Na izabranoj tabli nema zadataka koji pominju ovaj projekat."))) : null);
  }

  function CheckinsPage(props) {
    var ctx = props.ctx;
    var days = (ctx.pai && ctx.pai.checkins) || [];
    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Check-in"]] }),
      h("h1", null, "Check-in"), h("p", { className: "sub" }, "Doslovni odgovori iz evidencije, posljednjih 14 dana. Preskočena pitanja ostaju prazna, ništa se ne dopisuje."),
      days.length ? days.map(function (d) {
        var ans = d.answers || {};
        return h("div", { key: d.day, className: "card", style: { marginBottom: 12 } },
          h("div", { className: "card-h" }, h("h2", null, DAYS[new Date(d.day + "T12:00:00").getDay()] + ", " + fmtDate(d.day)), h(CheckinPill, { status: d.status })),
          Object.keys(ans).length ? CHECKIN_QUESTIONS.map(function (q, i) {
            var a = ans[String(i + 1)];
            return h("div", { key: i, className: "prop", style: { gridTemplateColumns: "minmax(0,1fr) minmax(0,1.4fr)", alignItems: "start" } },
              h("span", { className: "k" }, q), h("span", { style: { whiteSpace: "pre-wrap", color: a ? "var(--p-text)" : "var(--p-faint)" } }, a || "—"));
          }) : h(Empty, null, d.status === "no_data" ? "Nema podataka za ovaj dan." : "Još nema odgovora."));
      }) : h("div", { className: "card" }, h(Empty, null, "Nema check-in zapisa.")));
  }

  function DecisionsPage(props) {
    var ctx = props.ctx;
    var list = (ctx.pai && ctx.pai.decisions) || [];
    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Odluke"]] }),
      h("h1", null, "Odluke"), h("p", { className: "sub" }, "Dnevnik odluka iz evidencije, sa razlogom i statusom."),
      h("div", { className: "card" }, list.length ? list.map(function (dcs, i) {
        return h("div", { key: dcs.id, style: { padding: "10px 4px", borderTop: i ? "1px solid var(--p-line)" : "0" } },
          h("div", { style: { display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" } },
            h("span", { className: "label mono" }, dcs.id), h("b", { style: { fontWeight: 500 } }, dcs.decision || ""),
            dcs.actor ? h("span", { className: "tag" }, dcs.actor) : null),
          dcs.reason ? h("div", { className: "label" }, "Razlog: " + dcs.reason) : null,
          dcs.status ? h("div", { className: "label" }, "Status: " + String(dcs.status).replace(/\*\*/g, "")) : null);
      }) : h(Empty, null, "Nema odluka u evidenciji.")));
  }

  function DocPage(props) {
    var ctx = props.ctx, id = props.id;
    var ds = useState({ loading: true, doc: null, error: "" }); var d = ds[0], setD = ds[1];
    useEffect(function () {
      getJSON(PAI + "/entity/document/" + encodeURIComponent(id)).then(function (e) { var doc = flatEntity(e); doc.type = doc.type || "Dokument"; doc.title = doc.title || e.id; doc.date = doc.date || e.updated_at; setD({ loading: false, doc: doc, error: "" }); })
        .catch(function (e) { setD({ loading: false, doc: null, error: "Dokument nije učitan: " + errText(e) }); });
    }, [id]);
    var doc = d.doc;
    var a = doc && doc.agent ? agentInfo(doc.agent, ctx.cfg) : null;
    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Briefovi i izvještaji", function () { ctx.go("docs"); }], [id]] }),
      h(ErrorBox, { error: d.error }),
      d.loading ? h(Empty, null, "Učitavam…") : doc ? h("div", { className: "md" },
        h("span", { className: "tag" }, doc.type),
        h("h1", { style: { marginTop: 8 } }, doc.title),
        h("p", { className: "sub" },
          a ? h("a", { onClick: function () { ctx.go("agent", doc.agent); } }, h("span", { className: "dot", style: { background: a.color } }), " ", a.label) : null,
          a ? " · " : null, fmtDate(doc.date, true),
          doc.task ? h(Fragment, null, " · zadatak ", h("a", { className: "mono", style: { color: "var(--p-accent)" }, onClick: function () { ctx.go("task", doc.task); } }, doc.task)) : null),
        h("div", { className: "card", dangerouslySetInnerHTML: { __html: mdToHtml(doc.body) } })) : null);
  }

  function OppsPage(props) {
    var ctx = props.ctx;
    var opps = (ctx.pai && ctx.pai.opportunities) || [];
    var fs = useState({ cat: props.cat || "sve", st: "aktivne" }); var f = fs[0], setF = fs[1];
    var list = opps.filter(function (o) {
      var st = o.status || "nova";
      return (f.cat === "sve" || o.cat === f.cat) && (f.st === "sve" || (f.st === "aktivne" ? st !== "odbacena" : st === f.st));
    }).sort(function (a, b) { return ((a.status || "nova") === "nova" ? 0 : 1) - ((b.status || "nova") === "nova" ? 0 : 1) || (b.fit || 0) - (a.fit || 0); });
    var count = function (k) { return opps.filter(function (o) { return (k === "sve" || o.cat === k) && (o.status || "nova") === "nova"; }).length; };
    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Prilike"]] }),
      h("h1", null, "Prilike"), h("p", { className: "sub" }, "Šta su agenti našli: poslovi, klijenti, trendovi, biznis ideje i teme za učenje. Sortirano po uklapanju u tvoje ciljeve."),
      h("div", { className: "toolbar" },
        h("div", { className: "seg" }, [["sve", "Sve"]].concat(Object.keys(OCAT).map(function (k) { return [k, OCAT[k][0]]; })).map(function (x) {
          var n = count(x[0]);
          return h("button", { key: x[0], className: f.cat === x[0] ? "on" : "", onClick: function () { setF(Object.assign({}, f, { cat: x[0] })); } }, x[1], n ? h("span", { className: "label" }, " " + n) : null);
        })),
        h("div", { className: "chips" }, [["aktivne", "Aktivne"], ["nova", "Nove"], ["sacuvana", "Sačuvane"], ["uradu", "U radu"], ["odbacena", "Odbačene"]].map(function (x) {
          return h("button", { key: x[0], className: "chip" + (f.st === x[0] ? " on" : ""), onClick: function () { setF(Object.assign({}, f, { st: x[0] })); } }, x[1]);
        }))),
      h("div", { className: "legend", style: { marginBottom: 12 } }, h("span", null, h(Fit, { fit: 80 }), " uklapanje u vještine i ciljeve (0–100)"), h("span", null, h("span", { className: "tag warn" }, "provjeriti"), " podatak treba ponovo provjeriti")),
      list.length ? h("div", { className: "opps" }, list.map(function (o) { return h(OppCard, { key: o.id, o: o, ctx: ctx }); }))
        : h("div", { className: "card" }, h(Empty, null, opps.length ? "Nema prilika za ovaj filter." : "Još nema prilika u evidenciji. Specijalisti ih predaju Chiefu, a Chief ih upisuje kroz writer.")));
  }

  function OppCard(props) {
    var o = props.o, ctx = props.ctx, c = OCAT[o.cat] || ["Ostalo", "#6b6a65"], st = OSTAT[o.status || "nova"] || OSTAT.nova;
    var goals = (ctx.cfg && ctx.cfg.goals) || {};
    return h("button", { className: "opp", onClick: function () { ctx.go("opp", o.id); } },
      h("div", { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--p-muted)", width: "100%" } },
        h("span", { className: "dot", style: { background: c[1] } }), c[0], h("span", { className: "pill " + st[1], style: { marginLeft: "auto" } }, st[0])),
      h("div", { style: { fontWeight: 500, lineHeight: 1.35 } }, o.title),
      h("div", { className: "label", style: { flex: 1 } }, o.why),
      h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", width: "100%" } },
        h(Fit, { fit: o.fit }), o.goal ? h("span", { className: "tag" }, goals[o.goal] || o.goal) : null, o.recheck ? h("span", { className: "tag warn" }, "provjeriti") : null,
        h("span", { className: "label", style: { marginLeft: "auto" } }, fmtDate(o.date))),
      o.next ? h("div", { style: { fontSize: 12.5, borderTop: "1px solid var(--p-line)", paddingTop: 8, width: "100%" } }, h("span", { className: "label" }, "Sljedeće: "), o.next) : null);
  }

  function OppPage(props) {
    var ctx = props.ctx, id = props.id;
    var opps = (ctx.pai && ctx.pai.opportunities) || [];
    var o = opps.find(function (x) { return String(x.id) === String(id); });
    var ms = useState({ busy: false, error: "", ok: "" }); var m = ms[0], setM = ms[1];
    if (!o) return h(Fragment, null, h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Prilike", function () { ctx.go("opps"); }], [String(id)]] }), h(ErrorBox, { error: "Prilika nije pronađena." }));
    var c = OCAT[o.cat] || ["Ostalo", "#6b6a65"], st = OSTAT[o.status || "nova"] || OSTAT.nova;
    var a = o.agent ? agentInfo(o.agent, ctx.cfg) : null;
    var goals = (ctx.cfg && ctx.cfg.goals) || {};
    var related = opps.filter(function (x) { return x.id !== o.id && x.goal && x.goal === o.goal; }).slice(0, 4);

    var canWrite = !!(ctx.pai && ctx.pai.writerSupportsStatus);
    async function setStatus(status, msg) {
      setM({ busy: true, error: "", ok: "" });
      try { await sendJSON("POST", PAI + "/opportunities/" + encodeURIComponent(o.id), { status: status }); setM({ busy: false, error: "", ok: msg }); ctx.reload(); }
      catch (e) { setM({ busy: false, error: "Nije uspjelo: " + errText(e), ok: "" }); }
    }
    async function makeTask() {
      setM({ busy: true, error: "", ok: "" });
      try {
        var body = ["Prilika " + o.id + " (" + c[0] + ")", "", o.why || "", "", "Kako iskoristiti: " + (o.how || "-"), "Sljedeći korak: " + (o.next || "-"), o.source ? "Izvor: " + o.source : ""].join("\n");
        var r = await sendJSON("POST", kb("/tasks"), { title: o.next || o.title, body: body, triage: true, idempotency_key: "pai-opp-" + o.id });
        if (canWrite) await sendJSON("POST", PAI + "/opportunities/" + encodeURIComponent(o.id), { status: "uradu" });
        setM({ busy: false, error: "", ok: "Zadatak napravljen" + (r && r.task && r.task.id ? " (" + r.task.id + ")" : "") + " u trijaži. Chief ga dodjeljuje." + (canWrite ? "" : " Status prilike ostaje isti dok writer evidencije ne bude odobren.") });
        ctx.reload();
      } catch (e) { setM({ busy: false, error: "Nije uspjelo: " + errText(e), ok: "" }); }
    }

    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Prilike", function () { ctx.go("opps"); }], [String(o.id)]] }),
      h("div", { className: "detail" },
        h("div", null,
          h("div", { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--p-muted)" } }, h("span", { className: "dot", style: { background: c[1] } }), c[0]),
          h("h1", { style: { marginTop: 4 } }, o.title),
          h("p", { className: "sub" }, a ? h(Fragment, null, "Pronašao ", h("a", { onClick: function () { ctx.go("agent", o.agent); } }, a.label), " · ") : null, fmtDate(o.date), o.source ? " · izvor: " + o.source : ""),
          o.recheck ? h("div", { className: "card warn", style: { background: "var(--p-wait-bg)", color: "var(--p-wait)", fontSize: 13, marginBottom: 14 } }, "Podatak zavisi od vremena. Provjeri ga ponovo prije odluke.") : null,
          h("div", { className: "section" }, h("h3", null, "Šta je pronađeno i zašto je bitno"), h("div", null, o.why || "—")),
          o.how ? h("div", { className: "section" }, h("h3", null, "Kako da iskoristiš"), h("div", null, o.how)) : null,
          o.gaps && o.gaps.length ? h("div", { className: "section" }, h("h3", null, "Šta ti nedostaje"),
            o.gaps.map(function (g, i) { return h("div", { key: i, style: { padding: "3px 0" } }, "• ", g); }),
            h("button", { className: "more", style: { color: "var(--p-accent)", marginTop: 4 }, onClick: function () { ctx.go("opps", "ucenje"); } }, "→ prilike za učenje")) : null,
          h("div", { className: "section" }, h("h3", null, "Sljedeći korak"), h("div", null, o.next || "—"),
            h("div", { style: { display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" } },
              h("button", { className: "btn pri", disabled: m.busy, onClick: makeTask }, "Napravi zadatak"),
              canWrite ? h("button", { className: "btn", disabled: m.busy, onClick: function () { setStatus("sacuvana", "Sačuvano za kasnije."); } }, "Sačuvaj") : null,
              canWrite ? h("button", { className: "btn", disabled: m.busy, onClick: function () { setStatus("odbacena", "Odbačeno."); } }, "Odbaci") : null),
            canWrite ? null : h("div", { className: "label", style: { marginTop: 8 } }, "Sačuvaj/Odbaci će raditi kad writer evidencije dobije odobrenu podršku za status."),
            o.draft ? h("div", { className: "label", style: { marginTop: 8 } }, "Nacrt poruke ili prijave se nikad ne šalje bez tvog odobrenja (L2).") : null,
            m.error ? h("div", { className: "err", style: { marginTop: 10 } }, m.error) : null,
            m.ok ? h("div", { className: "label", style: { color: "var(--p-done)", marginTop: 8 } }, m.ok) : null),
          related.length ? h("div", { className: "section" }, h("h3", null, "Povezane prilike · " + (goals[o.goal] || o.goal)),
            related.map(function (r) { return h("button", { key: r.id, className: "row click", onClick: function () { ctx.go("opp", r.id); } }, h("span", { className: "dot", style: { background: (OCAT[r.cat] || ["", "#888"])[1] } }), h("span", { className: "t" }, r.title), h(Fit, { fit: r.fit })); })) : null),
        h("div", null, h("div", { className: "card" },
          h("div", { className: "prop" }, h("span", { className: "k" }, "Status"), h("span", null, h("span", { className: "pill " + st[1] }, st[0]))),
          h("div", { className: "prop" }, h("span", { className: "k" }, "Uklapanje"), h("span", null, h(Fit, { fit: o.fit }))),
          o.goal ? h("div", { className: "prop" }, h("span", { className: "k" }, "Cilj"), h("span", null, goals[o.goal] || o.goal)) : null,
          a ? h("div", { className: "prop" }, h("span", { className: "k" }, "Agent"), h("a", { onClick: function () { ctx.go("agent", o.agent); } }, a.label)) : null,
          h("div", { className: "prop" }, h("span", { className: "k" }, "Pronađeno"), h("span", null, fmtDate(o.date))),
          h("div", { className: "prop" }, h("span", { className: "k" }, "ID"), h("span", { className: "mono" }, o.id))))));
  }

  function SuggPage(props) {
    var ctx = props.ctx;
    var all = (ctx.pai && ctx.pai.suggestions) || [];
    var fs = useState("nova"); var f = fs[0], setF = fs[1];
    var bs = useState({ id: "", error: "", ok: {} }); var b = bs[0], setB = bs[1];
    var list = all.filter(function (s) { return f === "sve" || (s.status || "nova") === f; });
    var canWrite = !!(ctx.pai && ctx.pai.writerSupportsStatus);

    async function act(s, kind) {
      setB({ id: s.id, error: "", ok: b.ok });
      try {
        if (kind === "accept") {
          await sendJSON("POST", kb("/tasks"), { title: s.title, body: (s.why || "") + (s.sources ? "\n\nIzvor: " + s.sources : ""), triage: true, idempotency_key: "pai-sugg-" + s.id });
          if (canWrite) await sendJSON("POST", PAI + "/suggestions/" + encodeURIComponent(s.id), { status: "prihvacena" });
        } else {
          await sendJSON("POST", PAI + "/suggestions/" + encodeURIComponent(s.id), { status: kind });
        }
        var ok = Object.assign({}, b.ok); ok[s.id] = kind === "accept" ? "Zadatak napravljen u trijaži." : kind === "odbacena" ? "Odbačeno." : "Pomjereno za kasnije.";
        setB({ id: "", error: "", ok: ok });
        ctx.reload();
      } catch (e) { setB({ id: "", error: s.id + ": " + errText(e), ok: b.ok }); }
    }

    return h(Fragment, null,
      h(Crumbs, { items: [["Pregled", function () { ctx.go("home"); }], ["Prijedlozi"]] }),
      h("h1", null, "Prijedlozi"), h("p", { className: "sub" }, "Chief ih pravi iz zadataka, check-in-ova, ciljeva i dokumenata. Uz svaki piše na osnovu čega je nastao."),
      h("div", { className: "toolbar" }, h("div", { className: "chips" }, [["nova", "Novi"], ["kasnije", "Kasnije"], ["prihvacena", "Prihvaćeni"], ["odbacena", "Odbačeni"], ["sve", "Svi"]].map(function (x) {
        return h("button", { key: x[0], className: "chip" + (f === x[0] ? " on" : ""), onClick: function () { setF(x[0]); } }, x[1]);
      }))),
      b.error ? h("div", { className: "err" }, "Nije uspjelo: " + b.error) : null,
      h("div", { className: "card" }, list.length ? list.map(function (s, i) {
        var busy = b.id === s.id, done = b.ok[s.id];
        return h("div", { key: s.id, style: { display: "grid", gridTemplateColumns: "minmax(0,1fr) auto", gap: 14, alignItems: "start", paddingTop: i ? 14 : 0, marginTop: i ? 14 : 0, borderTop: i ? "1px solid var(--p-line)" : "0" } },
          h("div", null,
            h("div", { style: { fontWeight: 500 } }, s.title),
            h("div", { style: { margin: "2px 0 6px" } }, s.why),
            h("div", { className: "label" }, [s.sources ? "Izvor: " + s.sources : "", s.confidence !== undefined ? "sigurnost " + Math.round(Number(s.confidence) * 100) + "%" : "", s.impact ? "uticaj " + s.impact : ""].filter(Boolean).join(" · ")),
            done ? h("div", { className: "label", style: { color: "var(--p-done)", marginTop: 4 } }, done) : null),
          (s.status || "nova") === "prihvacena" || (s.status || "nova") === "odbacena" ? h("span", { className: "pill st-todo" }, (s.status === "prihvacena" ? "Prihvaćen" : "Odbačen")) :
            h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" } },
              h("button", { className: "btn pri", disabled: busy, onClick: function () { act(s, "accept"); } }, "Napravi zadatak"),
              canWrite ? h("button", { className: "btn", disabled: busy, onClick: function () { act(s, "kasnije"); } }, "Kasnije") : null,
              canWrite ? h("button", { className: "btn", disabled: busy, onClick: function () { act(s, "odbacena"); } }, "Odbaci") : null));
      }) : h(Empty, null, all.length ? "Nema prijedloga za ovaj filter." : "Još nema prijedloga u evidenciji. Upisuje ih Chief kroz writer evidencije.")));
  }

  // ---------------------------------------------------------------------------
  // Shell + in-plugin navigation (router-agnostic: history state on the same URL)
  // ---------------------------------------------------------------------------
  var NAV_KEY = "pai-os:route";
  function initialRoute() {
    try { var r = JSON.parse(sessionStorage.getItem(NAV_KEY) || "null"); if (r && r.page) return r; } catch (_) { /* ignore */ }
    return { page: "home", arg: null };
  }

  function Nav(props) {
    var ctx = props.ctx, route = props.route;
    var waitN = ctx.tasks.filter(function (t) { return t._lane === "wait"; }).length;
    var oppN = ((ctx.pai && ctx.pai.opportunities) || []).filter(function (o) { return (o.status || "nova") === "nova"; }).length;
    var suggN = ((ctx.pai && ctx.pai.suggestions) || []).filter(function (o) { return (o.status || "nova") === "nova"; }).length;
    var item = function (page, label, count, cls, match) {
      var on = route.page === page || (match && match.indexOf(route.page) !== -1);
      return h("button", { key: page, className: "nav-i" + (on ? " on" : ""), onClick: function () { ctx.go(page); } }, label, count ? h("span", { className: "count" + (cls ? " " + cls : "") }, count) : null);
    };
    var agentIds = Array.from(new Set(Object.keys((ctx.cfg && ctx.cfg.agents) || {}).concat(ctx.tasks.map(function (t) { return t.assignee; }).filter(Boolean))))
      .filter(function (a) { return cfgUsers(ctx.cfg).indexOf(String(a).toLowerCase()) === -1; });
    var boards = ctx.boards || [];
    return h("nav", { className: "nav", "aria-label": "Personal AI OS" },
      boards.length > 1 ? h("label", { className: "label", style: { padding: "0 10px 8px", display: "flex", flexDirection: "column", gap: 4 } }, "Tabla",
        h("select", {
          className: "board-select", value: BOARD,
          onChange: function (e) { ctx.setBoard(e.target.value); },
        }, h("option", { value: "" }, "Trenutna u Hermesu"),
          boards.map(function (b) { return h("option", { key: b.slug, value: b.slug }, b.name || b.slug); }))) : null,
      item("home", "Pregled"),
      item("inbox", "Čeka tebe", waitN),
      item("tasks", "Zadaci", 0, "", ["task"]),
      item("goals", "Ciljevi i projekti", 0, "", ["project"]),
      item("checkins", "Check-in"),
      item("docs", "Briefovi i izvještaji", 0, "", ["doc"]),
      item("opps", "Prilike", oppN, "v", ["opp"]),
      item("sugg", "Prijedlozi", suggN, "v"),
      item("decisions", "Odluke"),
      agentIds.length ? h("h6", null, "Agenti") : null,
      agentIds.map(function (id) {
        var a = agentInfo(id, ctx.cfg);
        return h("button", { key: id, className: "nav-i" + (route.page === "agent" && route.arg === id ? " on" : ""), style: a.inactive ? { opacity: 0.55 } : null, onClick: function () { ctx.go("agent", id); } },
          h("span", { className: "dot", style: { background: a.color } }), a.label);
      }));
  }

  /** Dark if the first non-transparent background behind `el` is dark; falls back to the OS preference. */
  function detectDark(el) {
    for (var n = el && el.parentElement; n; n = n.parentElement) {
      var m = getComputedStyle(n).backgroundColor.match(/rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/);
      if (m && (m[4] === undefined || Number(m[4]) > 0.5)) {
        return (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255 < 0.5;
      }
    }
    return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  }

  function useThemeMode() {
    var ref = React.useRef ? React.useRef(null) : hooks.useRef(null);
    var ms = useState("light"); var mode = ms[0], setMode = ms[1];
    useEffect(function () {
      var update = function () { if (ref.current) setMode(detectDark(ref.current) ? "dark" : "light"); };
      update();
      var obs = new MutationObserver(update);
      obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
      if (document.body) obs.observe(document.body, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
      var mq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
      if (mq && mq.addEventListener) mq.addEventListener("change", update);
      var t = setInterval(update, 5000);
      return function () { obs.disconnect(); if (mq && mq.removeEventListener) mq.removeEventListener("change", update); clearInterval(t); };
    }, []);
    return [ref, mode];
  }

  /**
   * Full-screen mode: hides the Hermes chrome (sidebar, page header) around the plugin without touching
   * Hermes code. Every sibling of each ancestor of the plugin root is hidden, ancestor padding/margins and
   * grid columns are neutralised, and everything is restored on exit or unmount. Re-applied every second
   * because Hermes may re-render its shell.
   */
  var FOCUS_KEY = "pai-os:focus";
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, LINK: 1, META: 1, TEMPLATE: 1, NOSCRIPT: 1 };
  function useFocusMode(rootRef, enabled) {
    useEffect(function () {
      if (!enabled) return undefined;
      var saved = new Map(); // element -> original style attribute (null = none)
      var remember = function (el) { if (!saved.has(el)) saved.set(el, el.getAttribute("style")); };
      var apply = function () {
        var node = rootRef.current;
        if (!node) return;
        while (node && node.parentElement && node !== document.body) {
          var parent = node.parentElement;
          Array.prototype.forEach.call(parent.children, function (sib) {
            if (sib === node || SKIP_TAGS[sib.tagName] || sib.getAttribute("aria-live") || sib.getAttribute("role") === "dialog") return;
            if (sib.style.getPropertyValue("display") === "none" && saved.has(sib)) return;
            remember(sib);
            sib.style.setProperty("display", "none", "important");
          });
          if (parent !== document.body && parent !== document.documentElement) {
            remember(parent);
            ["margin", "padding", "max-width", "border"].forEach(function (p) { parent.style.setProperty(p, p === "max-width" ? "none" : "0", "important"); });
            parent.style.setProperty("width", "100%", "important");
            if (getComputedStyle(parent).display.indexOf("grid") !== -1) parent.style.setProperty("grid-template-columns", "minmax(0,1fr)", "important");
          }
          remember(node);
          node.style.setProperty("grid-column", "1 / -1", "important");
          node = parent;
        }
      };
      apply();
      var t = setInterval(apply, 1000);
      return function () {
        clearInterval(t);
        saved.forEach(function (style, el) { if (style === null) el.removeAttribute("style"); else el.setAttribute("style", style); });
      };
    }, [enabled]);
  }

  function App() {
    var rs = useState(initialRoute); var route = rs[0], setRoute = rs[1];
    var theme = useThemeMode();
    var fs = useState(function () { try { return localStorage.getItem(FOCUS_KEY) !== "0"; } catch (_) { return true; } });
    var focus = fs[0], setFocusState = fs[1];
    var setFocus = function (on) { try { localStorage.setItem(FOCUS_KEY, on ? "1" : "0"); } catch (_) { /* ignore */ } setFocusState(on); };
    useFocusMode(theme[0], focus);
    var data = useData(); var state = data[0], reload = data[1];
    var cfg = (state.pai && state.pai.config) || {};
    var tasks = useMemo(function () { return flattenTasks(state.board, cfg); }, [state.board, state.pai]);

    var go = useCallback(function (page, arg) {
      var next = { page: page, arg: arg === undefined ? null : arg };
      try { sessionStorage.setItem(NAV_KEY, JSON.stringify(next)); history.pushState(Object.assign({}, history.state, { paios: next }), "", location.href); } catch (_) { /* ignore */ }
      setRoute(next);
      try { window.scrollTo(0, 0); } catch (_) { /* ignore */ }
    }, []);
    useEffect(function () {
      var onPop = function (e) {
        var r = e.state && e.state.paios;
        if (r) { setRoute(r); try { sessionStorage.setItem(NAV_KEY, JSON.stringify(r)); } catch (_) { /* ignore */ } }
      };
      window.addEventListener("popstate", onPop);
      return function () { window.removeEventListener("popstate", onPop); };
    }, []);

    var setBoard = useCallback(function (slug) {
      BOARD = slug || "";
      try { if (BOARD) localStorage.setItem(BOARD_KEY, BOARD); else localStorage.removeItem(BOARD_KEY); } catch (_) { /* ignore */ }
      go("home");
      reload();
    }, [go, reload]);
    var ctx = { go: go, reload: reload, cfg: cfg, tasks: tasks, pai: state.pai, board: state.board, boards: state.boards, setBoard: setBoard };
    var page;
    if (state.loading) page = h(Empty, null, "Učitavam podatke…");
    else switch (route.page) {
      case "inbox": page = h(InboxPage, { ctx: ctx }); break;
      case "tasks": page = h(TasksPage, { ctx: ctx }); break;
      case "task": page = h(TaskPage, { key: route.arg, ctx: ctx, id: route.arg }); break;
      case "agent": page = h(AgentPage, { key: route.arg, ctx: ctx, id: route.arg }); break;
      case "docs": page = h(DocsPage, { ctx: ctx }); break;
      case "doc": page = h(DocPage, { key: route.arg, ctx: ctx, id: route.arg }); break;
      case "opps": page = h(OppsPage, { key: "opps-" + (route.arg || ""), ctx: ctx, cat: route.arg }); break;
      case "opp": page = h(OppPage, { key: route.arg, ctx: ctx, id: route.arg }); break;
      case "sugg": page = h(SuggPage, { ctx: ctx }); break;
      case "goals": page = h(GoalsPage, { ctx: ctx }); break;
      case "project": page = h(ProjectPage, { key: route.arg, ctx: ctx, id: route.arg }); break;
      case "checkins": page = h(CheckinsPage, { ctx: ctx }); break;
      case "decisions": page = h(DecisionsPage, { ctx: ctx }); break;
      default: page = h(HomePage, { ctx: ctx });
    }

    return h("div", { className: "paios" + (focus ? " focus" : ""), ref: theme[0], "data-mode": theme[1] },
      h("header", { className: "appbar" },
        h("div", { className: "brand" }, h("span", { className: "logo" }, "V"), "Personal AI OS"),
        h("div", { className: "sp" }),
        h("button", { className: "btn", onClick: function () { setFocus(!focus); }, title: focus ? "Prikaži Hermes meni oko dashboarda" : "Sakrij Hermes meni" },
          focus ? "Prikaži Hermes meni" : "Cijeli ekran"),
        focus ? h("a", { className: "btn", href: "/kanban", title: "Otvori Hermes dashboard" }, "Hermes ↗") : null),
      h("div", { className: "layout" },
        h(Nav, { ctx: ctx, route: route }),
        h("main", { style: { minWidth: 0 } },
          h(ErrorBox, { error: state.boardErr }),
          h(ErrorBox, { error: state.paiErr }),
          h(ErrorBox, { error: state.pai && state.pai.registryError }),
          page,
          state.at ? h("div", { className: "label", style: { marginTop: 24, display: "flex", gap: 10, alignItems: "center" } },
            "Osvježeno " + String(state.at.getHours()).padStart(2, "0") + ":" + String(state.at.getMinutes()).padStart(2, "0") + " · automatski na 30 s",
            h("button", { className: "more", onClick: reload }, "Osvježi sad")) : null)));
  }

  window.__HERMES_PLUGINS__.register("pai-os", App);
})();
