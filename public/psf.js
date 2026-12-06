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
})();
