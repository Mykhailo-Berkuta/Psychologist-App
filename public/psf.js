(function () {
  var table = document.querySelector("table[data-psf]");
  if (!table) return;
  var tbody = table.tBodies[0];

  function allRows() { return Array.prototype.slice.call(tbody.rows); }
  function cellValue(tr, col) {
    var td = tr.cells[col];
    if (td.dataset.v !== undefined) return td.dataset.v;
    var t = td.textContent.trim();
    return t === "—" ? "" : t;
  }

  // ================= СОРТУВАННЯ =================
  var sortState = { col: -1, dir: 1 };
  var headers = Array.prototype.slice.call(table.tHead.rows[0].cells);
  headers.forEach(function (th, col) {
    if (!th.dataset.sort) return;
    th.style.cursor = "pointer";
    th.title = "Натисніть для сортування";
    th.addEventListener("click", function () { sortBy(col, th.dataset.sort); });
  });

  function sortBy(col, type) {
    sortState.dir = (sortState.col === col) ? -sortState.dir : 1;
    sortState.col = col;
    var rows = allRows();
    rows.sort(function (a, b) {
      var x = cellValue(a, col), y = cellValue(b, col);
      if (x === "" && y === "") return 0;
      if (x === "") return 1;
      if (y === "") return -1;
      var r;
      if (type === "num") r = parseFloat(x) - parseFloat(y);
      else if (type === "date") r = x < y ? -1 : (x > y ? 1 : 0);
      else r = x.localeCompare(y, "uk");
      return r * sortState.dir;
    });
    rows.forEach(function (tr) { tbody.appendChild(tr); });
    headers.forEach(function (th, i) {
      th.textContent = th.textContent.replace(/ [▲▼]$/, "");
      if (i === col) th.textContent += sortState.dir === 1 ? " ▲" : " ▼";
    });
  }

  // ================= ПОШУК (з підсвічуванням) =================
  var style = document.createElement("style");
  style.textContent =
    "tr.psf-found>td{background-color:#ffe066!important}" +
    "mark.psf-mark{background:#ff922b;color:#000;padding:0}";
  document.head.appendChild(style);

  var searchCols = (table.dataset.search || "").split(",").filter(Boolean).map(Number);
  var q = null;
  var originals = new Map();   // початковий текст комірок

  if (searchCols.length) {
    var bar = document.createElement("div");
    bar.className = "psf-toolbar app-card d-flex flex-wrap align-items-center gap-2 mb-3";
    bar.innerHTML =
      '<input type="search" id="psf-q" class="form-control" style="max-width:360px" placeholder="Пошук: ' +
      (table.dataset.hint || "") + '">' +
      '<button type="button" id="psf-clear" class="btn btn-outline-secondary">Очистити пошук</button>' +
      '<span id="psf-info" class="text-muted ms-2"></span>';
    table.parentNode.parentNode.insertBefore(bar, table.parentNode);
    q = document.getElementById("psf-q");
    q.addEventListener("input", runSearch);
    document.getElementById("psf-clear").addEventListener("click", function () {
      q.value = "";
      runSearch();
    });
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  function runSearch() {
    var text = q ? q.value.trim().toLowerCase() : "";
    var hasSearch = text !== "";
    var found = 0;
    allRows().forEach(function (tr) {
      var hit = !hasSearch;
      searchCols.forEach(function (col) {
        var td = tr.cells[col];
        if (!originals.has(td)) originals.set(td, td.textContent);
        var orig = originals.get(td);
        var pos = text ? orig.toLowerCase().indexOf(text) : -1;
        if (pos >= 0) {            // повний або частковий збіг
          hit = true;
          td.innerHTML = escapeHtml(orig.slice(0, pos)) +
            '<mark class="psf-mark">' + escapeHtml(orig.slice(pos, pos + text.length)) + "</mark>" +
            escapeHtml(orig.slice(pos + text.length));
        } else {
          td.textContent = orig;
        }
      });
      tr.classList.toggle("psf-found", hasSearch && hit);
      var visible = hit && matches(tr);
      tr.style.display = visible ? "" : "none";
      if (visible) found++;
    });
    var info = document.getElementById("psf-info");
    var filtersActive = Object.keys(saved).length > 0;
    if (info) {
      info.textContent = hasSearch || filtersActive
        ? "Знайдено рядків: " + found + " з " + allRows().length
        : "";
    }
  }

  // ================= ФІЛЬТРАЦІЯ =================
  var filterDefs = table.dataset.filters ? JSON.parse(table.dataset.filters) : [];
  var saved = {};     // збережені значення фільтра
  var dlg = null;

  var fstyle = document.createElement("style");
  fstyle.textContent =
    "dialog.psf-dialog{border:1px solid #adb5bd;border-radius:8px;padding:0;max-width:460px;width:92%}" +
    "dialog.psf-dialog::backdrop{background:rgba(0,0,0,.45)}";
  document.head.appendChild(fstyle);

  if (filterDefs.length) {
    var btns =
      '<button type="button" id="psf-apply" class="btn btn-primary">Накласти фільтр</button>' +
      '<button type="button" id="psf-reset" class="btn btn-outline-danger">Зняти фільтр</button>';
    if (!bar) {
      bar = document.createElement("div");
      bar.className = "psf-toolbar app-card d-flex flex-wrap align-items-center gap-2 mb-3";
      table.parentNode.parentNode.insertBefore(bar, table.parentNode);
    }
    var anchor = document.getElementById("psf-info");
    if (anchor) anchor.insertAdjacentHTML("beforebegin", btns);
    else {
      bar.insertAdjacentHTML(
        "beforeend",
        btns + '<span id="psf-info" class="text-muted ms-2"></span>'
      );
    }

    document.getElementById("psf-apply").addEventListener("click", function () {
      buildDialog();          // діалог відкривається зі збереженими значеннями
      dlg.showModal();
    });
    document.getElementById("psf-reset").addEventListener("click", function () {
      saved = {};             // знімаємо всі умови
      if (dlg) { dlg.remove(); dlg = null; }
      applyFilter();
    });
  }

  function distinct(col) {
    var set = {};
    allRows().forEach(function (tr) {
      var v = cellValue(tr, col);
      if (v !== "") set[v] = true;
    });
    return Object.keys(set).sort(function (a, b) { return a.localeCompare(b, "uk"); });
  }

  function bounds(col) {
    var v = allRows().map(function (tr) { return parseFloat(cellValue(tr, col)); })
                     .filter(function (n) { return !isNaN(n); });
    return v.length ? [Math.min.apply(null, v), Math.max.apply(null, v)] : [0, 0];
  }

  function buildDialog() {
    if (dlg) dlg.remove();
    dlg = document.createElement("dialog");
    dlg.className = "psf-dialog";
    var h = '<form method="dialog" id="psf-form"><div class="p-3 border-bottom"><h5 class="m-0">Фільтр</h5></div><div class="p-3">';
    filterDefs.forEach(function (f, i) {
      h += '<div class="mb-3"><div class="fw-bold mb-1">' + f.label + "</div>";
      if (f.type === "list") {                       // вибір значень зі списку (чекбокси)
        var chosen = saved[i] || [];
        distinct(f.col).forEach(function (v, k) {
          var id = "psf-" + i + "-" + k;
          h += '<div class="form-check"><input class="form-check-input" type="checkbox" id="' + id +
            '" data-f="' + i + '" value="' + escapeHtml(v) + '"' + (chosen.indexOf(v) >= 0 ? " checked" : "") + ">" +
            '<label class="form-check-label" for="' + id + '">' + escapeHtml(v) + "</label></div>";
        });
      } else if (f.type === "daterange") {
        var dates = saved[i] || { from: "", to: "" };
        h += '<div class="input-group"><span class="input-group-text">від</span>' +
          '<input type="date" class="form-control" data-f="' + i + '" data-b="from" value="' + dates.from + '">' +
          '<span class="input-group-text">до</span>' +
          '<input type="date" class="form-control" data-f="' + i + '" data-b="to" value="' + dates.to + '"></div>';
      } else {                                        // нижня і верхня межі
        var b = bounds(f.col), s = saved[i] || { from: "", to: "" };
        h += '<div class="input-group"><span class="input-group-text">від</span>' +
          '<input type="number" class="form-control" data-f="' + i + '" data-b="from" placeholder="' + b[0] + '" value="' + s.from + '">' +
          '<span class="input-group-text">до</span>' +
          '<input type="number" class="form-control" data-f="' + i + '" data-b="to" placeholder="' + b[1] + '" value="' + s.to + '"></div>';
      }
      h += "</div>";
    });
    h += '</div><div class="p-3 border-top d-flex justify-content-end gap-2">' +
      '<button type="button" id="psf-cancel" class="btn btn-outline-secondary">Скасувати</button>' +
      '<button type="submit" class="btn btn-primary">Ок</button></div></form>';
    dlg.innerHTML = h;
    document.body.appendChild(dlg);
    dlg.querySelector("#psf-cancel").addEventListener("click", function () { dlg.close(); });
    dlg.querySelector("#psf-form").addEventListener("submit", function () {
      readDialog();
      applyFilter();
    });
  }

  function readDialog() {
    saved = {};
    filterDefs.forEach(function (f, i) {
      if (f.type === "list") {
        var vals = Array.prototype.map.call(
          dlg.querySelectorAll('input[type=checkbox][data-f="' + i + '"]:checked'),
          function (c) { return c.value; });
        if (vals.length) saved[i] = vals;
      } else if (f.type === "daterange") {
        var dateFrom = dlg.querySelector('input[data-f="' + i + '"][data-b=from]').value;
        var dateTo = dlg.querySelector('input[data-f="' + i + '"][data-b=to]').value;
        if (dateFrom !== "" || dateTo !== "") saved[i] = { from: dateFrom, to: dateTo };
      } else {
        var from = dlg.querySelector('input[data-f="' + i + '"][data-b=from]').value;
        var to = dlg.querySelector('input[data-f="' + i + '"][data-b=to]').value;
        if (from !== "" || to !== "") saved[i] = { from: from, to: to };
      }
    });
  }

  function matches(tr) {
    return filterDefs.every(function (f, i) {
      var s = saved[i];
      if (!s) return true;
      var v = cellValue(tr, f.col);
      if (f.type === "list") return s.indexOf(v) >= 0;
      if (f.type === "daterange") {
        var date = v.slice(0, 10);
        if (!date && (s.from !== "" || s.to !== "")) return false;
        if (s.from !== "" && date < s.from) return false;
        if (s.to !== "" && date > s.to) return false;
        return true;
      }
      var n = parseFloat(v);
      if (isNaN(n)) return false;
      if (s.from !== "" && n < parseFloat(s.from)) return false;
      if (s.to !== "" && n > parseFloat(s.to)) return false;
      return true;
    });
  }

  function applyFilter() {
    runSearch();
  }
})();
