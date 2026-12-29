(function(){
  "use strict";
  const form=document.querySelector("[data-consultation-form]");
  if(!form)return;
  const service=form.querySelector("#serviceSelect"),price=form.querySelector("#agreedPrice"),start=form.querySelector("#consultation-start"),
    apply=form.querySelector("#applyBasePrice"),baseLabel=form.querySelector("#basePriceLabel"),
    durationPreview=form.querySelector("#durationPreview"),startPreview=form.querySelector("#startPreview"),
    endPreview=form.querySelector("#endPreview"),pricePreview=form.querySelector("#pricePreview");
  const editing=form.dataset.editing==="1",initialService=form.dataset.initialService,savedDuration=Number(form.dataset.initialDuration);
  let customPrice=editing||price.value!=="";
  function option(){return service.options[service.selectedIndex];}
  function duration(){return editing&&String(service.value)===initialService&&savedDuration>0?savedDuration:Number(option()?.dataset.duration||60);}
  function format(date){return date.slice(8,10)+"."+date.slice(5,7)+"."+date.slice(0,4)+" "+date.slice(11,16);}
  function refresh(){
    const n=duration(),base=option()?.dataset.price;
    durationPreview.textContent=n+" хв";
    baseLabel.textContent=base!==undefined?"Базова: "+base+" грн.":"";
    apply.hidden=price.readOnly||base===undefined||price.value===base;
    pricePreview.textContent=price.value===""?"—":price.value+" грн";
    const text=start.value;
    if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(text)){startPreview.textContent=endPreview.textContent="—";return;}
    const t=Date.parse(text+"Z");
    if(!Number.isFinite(t)){startPreview.textContent=endPreview.textContent="—";return;}
    const d=new Date(t+n*60000);
    startPreview.textContent=format(text);
    endPreview.textContent=Number.isFinite(d.getTime())?format(d.toISOString()):"—";
  }
  service.addEventListener("change",()=>{
    if(!price.readOnly&&!customPrice&&option()?.dataset.price!==undefined)price.value=option().dataset.price;
    refresh();
  });
  price.addEventListener("input",()=>{customPrice=price.value!=="";refresh();});
  start.addEventListener("input",refresh);
  apply.addEventListener("click",()=>{if(!price.readOnly&&option()?.dataset.price!==undefined){price.value=option().dataset.price;customPrice=false;refresh();price.focus();}});
  if(!editing&&!customPrice&&option()?.dataset.price!==undefined)price.value=option().dataset.price;
  const optional=form.querySelector("#optional-details");
  if(location.hash==="#optional-details"){optional.open=true;form.querySelector("#consultation-notes")?.focus();}
  refresh();
})();
