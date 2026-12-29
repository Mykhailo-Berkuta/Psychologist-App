(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root && root.document) api.init(root.document);
})(typeof window !== "undefined" ? window : null, function () {
  "use strict";

  function normalize(value) {
    return String(value ?? "").normalize("NFKC").replace(/[’ʼ‘]/g, "'").toLocaleLowerCase("uk").replace(/\s+/gu, " ").trim();
  }
  function decimal(value) {
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value ?? "").trim());
    if (!m) return null;
    const integer = m[2].replace(/^0+(?=\d)/, "");
    const fraction = (m[3] || "").replace(/0+$/, "");
    return { negative: m[1] === "-" && (integer !== "0" || fraction !== ""), integer, fraction };
  }
  function compareDecimal(a, b) {
    if (a.negative !== b.negative) return a.negative ? -1 : 1;
    let result = a.integer.length - b.integer.length;
    if (!result) result = a.integer < b.integer ? -1 : a.integer > b.integer ? 1 : 0;
    if (!result) {
      const length = Math.max(a.fraction.length, b.fraction.length);
      const x = a.fraction.padEnd(length, "0"), y = b.fraction.padEnd(length, "0");
      result = x < y ? -1 : x > y ? 1 : 0;
    }
    return a.negative ? -result : result;
  }
  function dateValue(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(String(value ?? "").trim());
    if (!m || +m[1] < 1000) return null;
    const day = m[1] + "-" + m[2] + "-" + m[3];
    const parsed = new Date(day + "T00:00:00Z");
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day || +m[4] > 23 || +m[5] > 59 || +m[6] > 59) return null;
    return day + "T" + (m[4] || "00") + ":" + (m[5] || "00") + ":" + (m[6] || "00");
  }
  const collator = new Intl.Collator("uk", { sensitivity: "base", numeric: true });
  function compareValues(a, b, type, dir = 1) {
    const parser = type === "num" ? decimal : type === "date" ? dateValue : v => normalize(v) || null;
    const x = parser(a), y = parser(b);
    // Missing/invalid values always sort last, including descending.
    if (x == null || y == null) return x == null ? y == null ? 0 : 1 : -1;
    const cmp = type === "num" ? compareDecimal(x, y) : type === "date" ? (x < y ? -1 : x > y ? 1 : 0) : collator.compare(x, y);
    return cmp * dir;
  }
  function searchMatches(values, query) {
    const terms = normalize(query).split(" ").filter(Boolean);
    const haystacks = values.map(normalize);
    return terms.every(term => haystacks.some(value => value.includes(term)));
  }
  function rangeValid(from, to, type) {
    const parse = type === "daterange" ? dateValue : decimal;
    const a = from === "" ? null : parse(from), b = to === "" ? null : parse(to);
    if ((from !== "" && a == null) || (to !== "" && b == null)) return false;
    return a == null || b == null || (type === "daterange" ? a <= b : compareDecimal(a, b) <= 0);
  }
  function rangeMatches(value, range, type) {
    const parse = type === "daterange" ? v => dateValue(v)?.slice(0, 10) ?? null : decimal;
    const compare = type === "daterange" ? (a, b) => a < b ? -1 : a > b ? 1 : 0 : compareDecimal;
    const v = parse(value), a = range.from === "" ? null : parse(range.from), b = range.to === "" ? null : parse(range.to);
    return v != null && (a == null || compare(v, a) >= 0) && (b == null || compare(v, b) <= 0);
  }
  function init(document) {
    document.querySelectorAll("table[data-psf]").forEach((table, tableIndex) => {
      if (table.dataset.psfReady === "true" || !table.tBodies[0] || !table.tHead?.rows[0]) return;
      table.dataset.psfReady = "true";
      const tbody = table.tBodies[0], headers = Array.from(table.tHead.rows[0].cells);
      const prefix = "psf-" + tableIndex;
      const rows = () => Array.from(tbody.rows);
      const cell = (row, col) => row.cells[col];
      const value = (row, col) => {
        const td = cell(row, col);
        if (!td) return "";
        return td.dataset.v !== undefined ? td.dataset.v : (td.textContent.trim() === "—" ? "" : td.textContent.trim());
      };
      const searchValue = (row, col) => cell(row, col)?.textContent || "";
      const validColumn = col => Number.isInteger(col) && col >= 0 && col < headers.length;
      // Merged visual cells may expose independent, opt-in row metadata.
      // Reject malformed/mixed definitions; other tables keep their original
      // physical-column mapping and never read arbitrary row properties.
      const validKey = key => typeof key==="string" && /^[a-z][a-z0-9-]{0,31}$/.test(key);
      const validField = d => Boolean(d&&(validColumn(d.col)&&d.key===undefined||validKey(d.key)&&d.col===undefined));
      const fieldValue = (row,def) => validKey(def.key) ? (row.getAttribute("data-psf-"+def.key)??"") : value(row,def.col);
      const fieldId = def => validKey(def.key) ? "key:"+def.key : "col:"+def.col;
      const searchCols = String(table.dataset.search || "").split(",").filter(Boolean).map(Number).filter(validColumn);
      let definitions = [], extraSorts = [];
      try {
        const parsed = JSON.parse(table.dataset.filters || "[]");
        if (Array.isArray(parsed)) definitions = parsed.filter(d => validField(d) && ["list", "range", "daterange"].includes(d.type) && typeof d.label === "string");
      } catch (_) { /* Invalid static configuration: preserve original table. */ }
      try {
        const parsed=JSON.parse(table.dataset.extraSorts||"[]");
        if(Array.isArray(parsed))extraSorts=parsed.filter(d=>validField(d)&&validKey(d.key)&&["text","num","date"].includes(d.type)&&typeof d.label==="string");
      } catch (_) { /* Additional sort controls are optional. */ }
      let saved = new Map(), query = null, info = null, filterButton = null, resetButton = null, dialog = null, extraSortSelect=null;
      const sortState = { field: "", dir: 1 };
      function el(tag, className, text) {
        const item = document.createElement(tag);
        if (className) item.className = className;
        if (text !== undefined) item.textContent = text;
        return item;
      }
      const sortable = [];
      function sortBy(def,dir) {
        sortState.field=fieldId(def);sortState.dir=dir;
        const sorted=rows().map((row,i)=>({row,i})).sort((a,b)=>
          compareValues(fieldValue(a.row,def),fieldValue(b.row,def),def.type,dir)||a.i-b.i);
        sorted.forEach(({row})=>tbody.append(row));
        sortable.forEach(item=>{
          const active=sortState.field===fieldId(item);
          item.th.setAttribute("aria-sort",active?dir===1?"ascending":"descending":"none");
          item.indicator.textContent=active?dir===1?"↑":"↓":"↕";
        });
        if(extraSortSelect)extraSortSelect.value=validKey(def.key)?def.key+":"+dir:"";
        document.dispatchEvent(new Event("psf:changed"));
      }
      headers.forEach((th, col) => {
        if (!["text", "num", "date"].includes(th.dataset.sort)) return;
        const label = th.textContent.trim();
        const button = el("button", "psf-sort-button");
        button.type = "button";
        button.setAttribute("aria-label", "Сортувати: " + (th.dataset.sortLabel || label));
        // Keep all original header nodes (icons, spans, tooltips). No HTML rewriting.
        if (th.querySelector("a,button,input,select,textarea")) button.append(el("span", "", "↕"));
        else while (th.firstChild) button.append(th.firstChild);
        const indicator = el("span", "psf-sort-arrow", "↕");
        indicator.setAttribute("aria-hidden", "true");
        button.append(indicator);
        th.append(button);
        th.setAttribute("aria-sort", "none");
        sortable.push({ th, col, indicator });
        button.addEventListener("click", () => {
          const def={col,type:th.dataset.sort};
          sortBy(def,sortState.field===fieldId(def)?-sortState.dir:1);
        });
      });

      function matches(row) {
        return definitions.every((def, i) => {
          const selected = saved.get(i);
          if (!selected) return true;
          if (def.type === "list") return selected.includes(fieldValue(row, def));
          return rangeMatches(fieldValue(row, def), selected, def.type);
        });
      }
      function refresh() {
        let found = 0;
        const text = query?.value || "";
        const hasSearch = normalize(text) !== "";
        const all = rows();
        all.forEach(row => {
          const hit = searchMatches(searchCols.map(col => searchValue(row, col)), text) && matches(row);
          row.hidden = !hit;
          row.classList.toggle("psf-hidden", !hit);
          row.classList.toggle("psf-found", hit && hasSearch);
          if (hit) found++;
        });
        if (info) info.textContent = "Показано " + found + " з " + all.length + (!found && all.length ? " · Нічого не знайдено" : "");
        if (filterButton) {
          filterButton.textContent = saved.size ? "Фільтри (" + saved.size + ")" : "Фільтри";
          filterButton.classList.toggle("psf-filters-active",saved.size>0);
        }
        if (resetButton) resetButton.disabled = !text.length && !saved.size;
        document.dispatchEvent(new Event("psf:changed"));
      }
      if (!searchCols.length && !definitions.length && !extraSorts.length) return;
      const toolbar = el("div", "psf-toolbar app-card");
      const title = el("span", "visually-hidden", "Пошук і фільтри таблиці");
      toolbar.append(title);
      if (searchCols.length) {
        const group = el("div", "psf-search");
        query = el("input", "form-control");
        query.type = "search"; query.id = prefix + "-q";
        const hint = table.dataset.hint || "значення у таблиці";
        query.placeholder = "Пошук: " + hint;
        query.setAttribute("aria-label", "Пошук: " + hint);
        query.addEventListener("input", refresh);
        group.append(query); toolbar.append(group);
      }
      if (definitions.length) {
        filterButton = el("button", "btn btn-outline-primary", "Фільтри");
        filterButton.type = "button"; filterButton.id = prefix + "-filters";
        filterButton.setAttribute("aria-haspopup", "dialog");
        filterButton.setAttribute("aria-controls",prefix+"-dialog");
        filterButton.addEventListener("click", () => buildDialog());
        toolbar.append(filterButton);
      }
      resetButton = el("button", "btn btn-outline-secondary psf-reset", "Скинути");
      resetButton.type = "button";
      resetButton.setAttribute("aria-label",searchCols.length&&definitions.length?"Скинути пошук і фільтри":searchCols.length?"Скинути пошук":"Скинути фільтри");
      resetButton.addEventListener("click", () => {
        if (query) query.value = "";
        saved = new Map();
        (query || filterButton)?.focus();
        refresh();
      });
      toolbar.append(resetButton);
      if(extraSorts.length) {
        extraSortSelect=el("select","form-select psf-extra-sort");
        extraSortSelect.setAttribute("aria-label","Додаткове сортування");
        const placeholder=el("option","","Інші сортування");placeholder.value="";placeholder.disabled=true;placeholder.selected=true;
        extraSortSelect.append(placeholder);
        const choices=new Map();
        extraSorts.forEach(def=>{
          [1,-1].forEach(dir=>{
            const id=def.key+":"+dir;
            if(choices.has(id))return;
            choices.set(id,{def,dir});
            const option=el("option","",def.label+(def.type==="text"?(dir===1?" (А–Я)":" (Я–А)"):(dir===1?" ↑":" ↓")));
            option.value=id;option.setAttribute("aria-label",def.label+(dir===1?", за зростанням":", за спаданням"));
            extraSortSelect.append(option);
          });
        });
        extraSortSelect.addEventListener("change",()=>{const choice=choices.get(extraSortSelect.value);if(choice)sortBy(choice.def,choice.dir);});
        toolbar.append(extraSortSelect);
      }
      info = el("span", "psf-info text-muted small");
      info.setAttribute("role", "status"); info.setAttribute("aria-live", "polite");
      toolbar.append(info);
      const wrapper = table.closest(".table-responsive") || table;
      wrapper.parentNode.insertBefore(toolbar, wrapper);

      function buildDialog() {
        if (dialog) dialog.remove();
        dialog = el("dialog", "psf-dialog");
        dialog.id = prefix + "-dialog";
        dialog.setAttribute("aria-labelledby", prefix + "-dialog-title");
        const form = el("form", "psf-filter-form"); form.noValidate = true;
        const top = el("div", "psf-dialog-head");
        const heading = el("h2", "h5 mb-1", "Фільтри"); heading.id = prefix + "-dialog-title";
        top.append(heading, el("p", "small text-muted mb-0", "У межах списку — будь-яке вибране значення; між різними умовами — усі одночасно."));
        const body = el("div", "psf-dialog-body");
        const error = el("p", "alert alert-danger py-2 mb-2"); error.hidden = true; error.setAttribute("role", "alert");
        body.append(error);
        const controls = [];
        definitions.forEach((def, i) => {
          const group = el("fieldset", "psf-filter-group");
          group.append(el("legend", "h6", def.label));
          const active = saved.get(i);
          if (def.type === "list") {
            const options = Array.from(new Set(rows().map(row => fieldValue(row, def)))).sort((a,b) => compareValues(a,b,"text"));
            const list = el("div", "psf-options");
            if (!options.length) list.append(el("p", "small text-muted", "Доступних значень немає."));
            const inputs = options.map((v, k) => {
              const label = el("label", "form-check");
              const input = el("input", "form-check-input");
              input.type = "checkbox"; input.id = prefix + "-f-" + i + "-" + k;input.value = v;input.checked = Boolean(active?.includes(v));
              label.htmlFor = input.id;
              label.append(input, el("span","form-check-label", v || "Не вказано"));list.append(label);
              return input;
            });
            group.append(list);controls.push({ def, inputs });
          } else {
            const fields = el("div", "psf-range");
            const inputs = ["from", "to"].map(key => {
              const label = el("label", "small", key === "from" ? "Від (включно)" : "До (включно)");
              const input = el("input", "form-control");
              input.type = def.type === "daterange" ? "date" : "number";
              if (input.type === "number") input.step = "any";
              input.value = active?.[key] || "";
              input.id = prefix + "-f-" + i + "-" + key;label.htmlFor = input.id;
              label.append(input);fields.append(label);return input;
            });
            group.append(fields);controls.push({ def, inputs });
          }
          body.append(group);
        });
        const bottom = el("div", "psf-dialog-foot");
        const cancel = el("button", "btn btn-outline-secondary", "Скасувати");cancel.type = "button";
        cancel.addEventListener("click", () => dialog.close());
        const submit = el("button", "btn btn-primary", "Застосувати");submit.type = "submit";
        bottom.append(cancel, submit);form.append(top, body, bottom);dialog.append(form);document.body.append(dialog);
        form.addEventListener("submit", event => {
          event.preventDefault();
          error.hidden = true;
          const next = new Map();
          for (let i=0;i<controls.length;i++) {
            const {def,inputs} = controls[i];
            inputs.forEach(input=>input.removeAttribute("aria-invalid"));
            if (def.type === "list") {
              const selected=inputs.filter(input=>input.checked).map(input=>input.value);
              if (selected.length) next.set(i, selected);
            } else {
              const [from,to] = inputs;
              if (from.validity.badInput || to.validity.badInput || !rangeValid(from.value,to.value,def.type)) {
                error.textContent = def.label + ": перевірте межі; «від» має бути не пізніше / не більше ніж «до».";
                error.hidden = false;from.setAttribute("aria-invalid","true");to.setAttribute("aria-invalid","true");
                (to.validity.badInput ? to : from).focus();error.scrollIntoView({block:"nearest"});
                return;
              }
              if (from.value !== "" || to.value !== "") next.set(i,{from:from.value,to:to.value});
            }
          }
          saved=next;refresh();dialog.close();
        });
        dialog.addEventListener("close",()=>filterButton.focus(),{once:true});
        dialog.showModal();
      }
      refresh();
    });
  }
  return { init, normalize, decimal, compareDecimal, compareValues, dateValue, rangeValid, rangeMatches, searchMatches };
});
