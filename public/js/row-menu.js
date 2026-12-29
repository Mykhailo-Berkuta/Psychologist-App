/* Row actions: keep one live menu node, outside clipping/stacking table containers. */
(function () {
  "use strict";
  let active = null, sequence = 0, frame = 0;
  const margin = 8, gap = 4;
  const triggerSelector = "[data-row-menu]";
  const items = menu => [...menu.querySelectorAll(".dropdown-item")].filter(el =>
    !el.disabled && !el.classList.contains("disabled") && el.getAttribute("aria-disabled") !== "true");
  // Only a genuinely overflowing table gets scroll navigation. This removes
  // the sticky overlay when it would obscure columns and exposes horizontal
  // navigation even above a long journal (without page-wide overflow).
  document.querySelectorAll(".table-responsive").forEach((region,index) => {
    region.id=region.id||"table-scroll-"+(index+1);
    region.setAttribute("role","region");
    const title=region.closest("section")?.querySelector("h2")?.textContent || document.querySelector("h1")?.textContent || "Дані";
    if(!region.hasAttribute("aria-label"))region.setAttribute("aria-label","Таблиця: "+title.trim());
    const nav=document.createElement("div"),hint=document.createElement("span");
    nav.className="table-scroll-actions";nav.hidden=true;hint.className="table-scroll-help";
    hint.textContent="Таблиця ширша за вікно";nav.append(hint);
    function button(direction,text,label){
      const el=document.createElement("button");el.type="button";el.className="btn btn-sm btn-outline-secondary";
      el.textContent=text;el.setAttribute("aria-label",label);el.setAttribute("aria-controls",region.id);
      el.addEventListener("click",()=>region.scrollBy({left:direction*Math.max(160,region.clientWidth*.8),behavior:"instant"}));nav.append(el);return el;
    }
    const prev=button(-1,"← Ліворуч","Прокрутити таблицю ліворуч"),next=button(1,"Праворуч →","Прокрутити таблицю праворуч");
    region.before(nav);
    function update(){
      const limit=region.scrollWidth-region.clientWidth,overflow=limit>2,focused=document.activeElement;
      region.classList.toggle("is-overflowing",overflow);nav.hidden=!overflow;
      region.tabIndex=overflow?0:-1;
      const atStart=region.scrollLeft<=1,atEnd=region.scrollLeft>=limit-1;
      prev.disabled=atStart;next.disabled=atEnd;
      // If navigation reaches an end, keep focus available via the opposite
      // direction rather than disabling the user's currently focused button.
      if(focused===prev&&atStart&&overflow)next.focus({preventScroll:true});
      if(focused===next&&atEnd&&overflow)prev.focus({preventScroll:true});
      if(!overflow&&nav.contains(focused))region.focus({preventScroll:true});
    }
    region.addEventListener("scroll",update,{passive:true});
    const observer=new ResizeObserver(update);observer.observe(region);
    const table=region.querySelector("table");if(table)observer.observe(table);
    document.addEventListener("psf:changed",update);update();
  });
  document.querySelectorAll(triggerSelector).forEach(trigger => {
    const menu = trigger.parentElement.querySelector(".row-menu-list");
    if (!menu) return;
    menu.id = menu.id || "row-menu-" + (++sequence);
    trigger.id=trigger.id||menu.id+"-trigger";
    trigger.setAttribute("aria-controls", menu.id);
    menu.setAttribute("aria-labelledby",trigger.id);
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-haspopup", "menu");
    menu.setAttribute("role", "menu");
    menu.querySelectorAll("li").forEach(li => li.setAttribute("role", "none"));
    menu.querySelectorAll(".dropdown-divider").forEach(el => el.setAttribute("role", "separator"));
    menu.querySelectorAll(".dropdown-item").forEach(el => {
      el.setAttribute("role", "menuitem");
      el.tabIndex = -1;
    });
  });

  function close(restore = false) {
    if (!active) return;
    const {trigger,menu,parent,next} = active;
    active = null;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    trigger.setAttribute("aria-expanded", "false");
    menu.classList.remove("show", "row-menu-portal");
    menu.style.removeProperty("left");
    menu.style.removeProperty("top");
    menu.style.removeProperty("max-height");
    menu.style.removeProperty("max-width");
    parent.insertBefore(menu, next?.parentNode === parent ? next : null);
    if (restore && trigger.isConnected && trigger.getClientRects().length) trigger.focus({preventScroll:true});
  }

  function position() {
    frame = 0;
    if (!active) return;
    const {trigger,menu} = active;
    const anchor = trigger.getBoundingClientRect();
    const vv = window.visualViewport;
    const left = vv?.offsetLeft || 0, top = vv?.offsetTop || 0;
    const right = left + (vv?.width || document.documentElement.clientWidth);
    const bottom = top + (vv?.height || document.documentElement.clientHeight);
    // A filtered row or an anchor scrolled out of its clipping container
    // must not leave a detached-looking menu capable of mutating that row.
    const hit = document.elementFromPoint(anchor.left + anchor.width / 2, anchor.top + anchor.height / 2);
    if (!trigger.isConnected || !anchor.width || !anchor.height || !trigger.contains(hit)) {
      close(false);return;
    }
    menu.style.maxWidth = Math.max(1,right-left-2*margin) + "px";
    menu.style.maxHeight = "none";
    const rect = menu.getBoundingClientRect();
    const below = Math.max(0,bottom-margin-anchor.bottom-gap);
    const above = Math.max(0,anchor.top-top-margin-gap);
    const flip = rect.height > below && above > below;
    const available = flip ? above : below;
    if (available < 32) { close(true);return; }
    menu.style.maxHeight = Math.floor(available) + "px";
    const measured = menu.getBoundingClientRect();
    menu.style.left = Math.max(left+margin,Math.min(anchor.right-measured.width,right-margin-measured.width)) + "px";
    menu.style.top = Math.max(top+margin,flip?anchor.top-gap-measured.height:anchor.bottom+gap) + "px";
  }
  function schedule() {
    if (active && !frame) frame = requestAnimationFrame(position);
  }
  function open(trigger, last=false) {
    if (active?.trigger === trigger) {close(true);return;}
    close(false);
    const menu = trigger.parentElement.querySelector(".row-menu-list");
    if (!menu || !items(menu).length) return;
    active = {trigger,menu,parent:menu.parentNode,next:menu.nextSibling};
    trigger.setAttribute("aria-expanded", "true");
    menu.classList.add("row-menu-portal","show");
    // Move, never clone/serialize: the real links, record IDs and delegated
    // handlers survive sorting, filtering and subsequent menu openings.
    document.body.append(menu);
    // Measure while it cannot accidentally hit-test over its own trigger.
    menu.style.left = "-10000px";
    menu.style.top = "0px";
    position();
    if (active) {
      const list=items(menu);(last?list[list.length-1]:list[0]).focus({preventScroll:true});
    }
  }
  // Capture selection before the app's document-level action dispatch opens
  // a confirmation modal. Keep keyboard focus at the originating row.
  document.addEventListener("click", event => {
    const trigger=event.target.closest?.(triggerSelector);
    if (trigger) {event.preventDefault();open(trigger);return;}
    if (!active) return;
    const item=event.target.closest?.(".dropdown-item");
    if (item && active.menu.contains(item) && items(active.menu).includes(item)) close(true);
    else if (!active.menu.contains(event.target)) close(false);
  },true);
  document.addEventListener("pointerdown",event=>{
    if (active && !active.menu.contains(event.target) && !active.trigger.contains(event.target)) close(false);
  },true);
  document.addEventListener("focusin",event=>{
    if (active && !active.menu.contains(event.target) && !active.trigger.contains(event.target)) close(false);
  });
  document.addEventListener("keydown",event=>{
    const trigger=event.target.closest?.(triggerSelector);
    if (trigger && ["ArrowDown","ArrowUp"].includes(event.key)) {
      event.preventDefault();if(active?.trigger!==trigger)open(trigger,event.key==="ArrowUp");else (event.key==="ArrowUp"?items(active.menu).at(-1):items(active.menu)[0])?.focus();return;
    }
    if (!active) return;
    if (event.key==="Escape") {event.preventDefault();event.stopPropagation();close(true);return;}
    if (event.key==="Tab") {close(true);return;}
    if (!active.menu.contains(event.target)) return;
    const list=items(active.menu), index=list.indexOf(document.activeElement);
    if (["ArrowDown","ArrowUp","Home","End"].includes(event.key)) {
      event.preventDefault();
      const next=event.key==="Home"?0:event.key==="End"?list.length-1:
        event.key==="ArrowDown"?(index+1)%list.length:(index+list.length-1)%list.length;
      list[next]?.focus();
    }
  },true);
  document.addEventListener("scroll",event=>{
    if (active && !active.menu.contains(event.target)) schedule();
  },true);
  document.addEventListener("psf:changed",()=>close(true));
  window.addEventListener("resize",schedule);
  window.visualViewport?.addEventListener("resize",schedule);
  window.visualViewport?.addEventListener("scroll",schedule);
})();
