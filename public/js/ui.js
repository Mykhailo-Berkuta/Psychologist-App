(function () {
  const confirmQueue = { current: Promise.resolve() };
  const toastLabels = {
    success: "Успішно",
    danger: "Помилка",
    warning: "Увага",
    info: "Інформація",
  };

  function getToastContainer() {
    let container = document.getElementById("toast-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "toast-container";
      container.className = "toast-container";
      container.setAttribute("aria-live", "polite");
      container.setAttribute("aria-atomic", "true");
      document.body.appendChild(container);
    }
    return container;
  }

  function toast(message, type) {
    const toastType = Object.prototype.hasOwnProperty.call(toastLabels, type) ? type : "success";
    const element = document.createElement("div");
    element.className = `toast app-toast app-toast--${toastType}`;
    element.setAttribute("role", toastType === "danger" ? "alert" : "status");

    const header = document.createElement("div");
    header.className = "toast-header";
    const label = document.createElement("strong");
    label.className = "me-auto";
    label.textContent = toastLabels[toastType];
    const close = document.createElement("button");
    close.type = "button";
    close.className = "btn-close";
    close.setAttribute("data-bs-dismiss", "toast");
    close.setAttribute("aria-label", "Закрити");
    header.append(label, close);

    const body = document.createElement("div");
    body.className = "toast-body";
    body.textContent = String(message == null ? "" : message);
    element.append(header, body);
    getToastContainer().appendChild(element);

    const instance = bootstrap.Toast.getOrCreateInstance(element, {
      autohide: true,
      delay: toastType === "danger" ? 8000 : 4000,
    });
    element.addEventListener("hidden.bs.toast", () => element.remove(), { once: true });
    instance.show();
    return instance;
  }

  function confirmDialog(options) {
    const config = options || {};
    const previousFocus = document.activeElement;
    const modalElement = document.getElementById("confirmModal");
    const title = document.getElementById("confirmModalTitle");
    const message = document.getElementById("confirmModalMessage");
    const confirmButton = document.getElementById("confirmModalConfirm");
    const cancelButton = document.getElementById("confirmModalCancel");
    const variantNames = ["primary", "secondary", "success", "danger", "warning", "info"];
    const variant = variantNames.includes(config.variant) ? config.variant : "primary";

    title.textContent = config.title || "Підтвердити дію";
    message.textContent = config.message || "";
    confirmButton.textContent = config.confirmText || "Підтвердити";
    cancelButton.textContent = config.cancelText || "Назад";
    variantNames.forEach((name) => confirmButton.classList.remove(`btn-${name}`));
    confirmButton.classList.add(`btn-${variant}`);

    return new Promise((resolve) => {
      const modal = bootstrap.Modal.getOrCreateInstance(modalElement);
      let selectedResult = null;
      const onConfirm = () => {
        selectedResult = true;
        modal.hide();
      };
      const onShown = () => {
        if (variant === "danger") cancelButton.focus();
      };
      const onHidden = () => {
        confirmButton.removeEventListener("click", onConfirm);
        modalElement.removeEventListener("shown.bs.modal", onShown);
        modalElement.removeEventListener("hidden.bs.modal", onHidden);
        if(previousFocus?.isConnected&&previousFocus.getClientRects().length)previousFocus.focus({preventScroll:true});
        resolve(selectedResult === true);
      };

      confirmButton.addEventListener("click", onConfirm);
      modalElement.addEventListener("shown.bs.modal", onShown, { once: true });
      modalElement.addEventListener("hidden.bs.modal", onHidden, { once: true });
      modal.show();
    });
  }

  function showFlash() {
    const stored = sessionStorage.getItem("flash");
    if (!stored) return;
    sessionStorage.removeItem("flash");

    try {
      const flash = JSON.parse(stored);
      if (flash && flash.message) toast(flash.message, flash.type || "success");
    } catch (error) {
      console.error("Не вдалося прочитати сповіщення:", error);
    }
  }

  function flash(message, type) {
    sessionStorage.setItem("flash", JSON.stringify({
      message: String(message == null ? "" : message),
      type: type || "success",
    }));
  }

  function clearFormError(form) {
    form.querySelectorAll("[data-ui-feedback]").forEach(node=>node.remove());
    form.querySelectorAll("[data-ui-invalid]").forEach(control=>{
      control.classList.remove("is-invalid");control.removeAttribute("aria-invalid");
      const described=control.dataset.uiPreviousDescribedby;
      if(described)control.setAttribute("aria-describedby",described);else control.removeAttribute("aria-describedby");
      delete control.dataset.uiInvalid;delete control.dataset.uiPreviousDescribedby;
    });
    const error=form.querySelector(".form-error");
    if(error){error.hidden=true;error.textContent="";}
  }
  function showFormError(form, payload) {
    clearFormError(form);
    const message=typeof payload==="string"?payload:String(payload?.error||"Не вдалося зберегти. Спробуйте пізніше");
    let summary=form.querySelector(".form-error");
    if(!summary){
      summary=document.createElement("div");summary.className="alert alert-danger form-error";summary.setAttribute("role","alert");summary.tabIndex=-1;form.prepend(summary);
    }
    summary.hidden=false;summary.textContent=message;
    const field=typeof payload==="object"&&typeof payload.field==="string"?payload.field:null;
    const controls=field?Array.from(form.elements).filter(el=>el.name===field&&!el.disabled&&el.type!=="hidden"): [];
    const control=controls[0];
    if(control){
      const details=control.closest("details");if(details)details.open=true;
      const feedback=document.createElement("div");feedback.className="text-danger small mt-1";feedback.dataset.uiFeedback="true";
      feedback.id=(control.id||"form-field")+"-server-error";feedback.textContent=message;
      const group=controls.length>1?control.closest("fieldset"):null;
      (group||control).insertAdjacentElement("afterend",feedback);
      controls.forEach(item=>{
        item.dataset.uiInvalid="true";item.dataset.uiPreviousDescribedby=item.getAttribute("aria-describedby")||"";
        item.classList.add("is-invalid");item.setAttribute("aria-invalid","true");
        item.setAttribute("aria-describedby",[item.dataset.uiPreviousDescribedby,feedback.id].filter(Boolean).join(" "));
      });
      control.focus();control.scrollIntoView({block:"nearest"});
    }else{summary.focus();summary.scrollIntoView({block:"nearest"});}
  }

  async function responseError(response) {
    const text=(await response.text()).trim();
    if(!text||text.startsWith("<"))return {error:"Не вдалося зберегти. Спробуйте пізніше"};
    try{
      const data=JSON.parse(text);
      if(data&&data.error)return {error:String(data.error),field:typeof data.field==="string"?data.field:null};
      return {error:"Не вдалося зберегти. Спробуйте пізніше"};
    }catch(error){return {error:text};}
  }
  function csrfHeaders(extra={}){
    const value=document.querySelector('meta[name="csrf-token"]')?.content;
    return /^[0-9a-f]{64}$/.test(value||"")?{...extra,"X-CSRF-Token":value}:{...extra};
  }
  function sameOriginPath(path){
    try{
      if(typeof path!=="string"||!path.startsWith("/")||path.startsWith("//"))return null;
      const target=new URL(path,location.origin);
      return target.origin===location.origin?target.pathname+target.search+target.hash:null;
    }catch(_){return null;}
  }
  function busy(form){
    if(form.dataset.submitting==="true")return null;
    clearFormError(form);form.dataset.submitting="true";form.setAttribute("aria-busy","true");
    const buttons=Array.from(form.querySelectorAll('button[type="submit"],input[type="submit"]')).map(element=>({element,wasDisabled:element.disabled}));
    buttons.forEach(({element})=>{element.disabled=true;element.setAttribute("aria-busy","true");});
    return ()=>{
      delete form.dataset.submitting;form.removeAttribute("aria-busy");
      buttons.forEach(({element,wasDisabled})=>{element.disabled=wasDisabled;element.removeAttribute("aria-busy");});
    };
  }
  function handlePostForm(form) {
    const action=new URL(form.action,window.location.href);
    if(form.method.toLowerCase()!=="post"||form.hasAttribute("data-native")||form.target.toLowerCase()==="_blank"||action.pathname==="/login")return;
    form.addEventListener("submit",async event=>{
      event.preventDefault();
      const body=new URLSearchParams(new FormData(form));
      const done=busy(form);if(!done)return;
      try{
        const response=await fetch(form.action,{method:"POST",body,headers:csrfHeaders({"Content-Type":"application/x-www-form-urlencoded","X-Requested-With":"fetch"}),credentials:"same-origin"});
        if(response.status===401){location.href="/login";return;}
        if(response.redirected&&response.ok){
          const target=new URL(response.url,location.href);
          if(target.origin!==location.origin){showFormError(form,"Небезпечний напрямок переходу");return;}
          if(target.pathname!=="/login")flash(form.dataset.success||"Збережено");
          location.href=target.href;return;
        }
        showFormError(form,await responseError(response));
      }catch(error){showFormError(form,"Немає зв'язку із сервером. Перевірте з'єднання");}
      finally{done();}
    });
  }
  function handleJsonForm(form){
    const method=form.dataset.jsonMethod;
    if(!["PUT","POST"].includes(method))return;
    form.addEventListener("submit",async event=>{
      event.preventDefault();
      const input=new FormData(form),body=Object.create(null);
      for(const key of new Set(input.keys())){
        const values=input.getAll(key);body[key]=key==="topic_ids"||values.length>1?values:values[0];
      }
      if(form.querySelector('[name="topic_ids"]')&&!Object.hasOwn(body,"topic_ids"))body.topic_ids=[];
      const done=busy(form);if(!done)return;
      try{
        const response=await fetch(form.action,{method,headers:csrfHeaders({"Content-Type":"application/json","Accept":"application/json"}),body:JSON.stringify(body),credentials:"same-origin"});
        if(response.status===401){location.href="/login";return;}
        if(!response.ok){showFormError(form,await responseError(response));return;}
        const result=await response.json();const target=sameOriginPath(result.redirect);
        if(!target){showFormError(form,"Не вдалося підтвердити збереження");return;}
        flash(result.message||form.dataset.success||"Збережено");location.href=target;
      }catch(error){showFormError(form,"Немає зв'язку із сервером. Перевірте з'єднання");}
      finally{done();}
    });
  }
  window.ui = {
    csrfHeaders,
    toast(message, type = "success") {
      return toast(message, type);
    },
    flash,
    confirm(options) {
      const pending = confirmQueue.current.then(() => confirmDialog(options));
      confirmQueue.current = pending.then(() => undefined, () => undefined);
      return pending;
    },
    error(message) {
      return toast(message, "danger");
    },
  };

  function initializeUi() {
    showFlash();
    document.addEventListener("invalid",event=>{const details=event.target.closest?.("details");if(details)details.open=true;},true);
    document.querySelectorAll("main form[method]").forEach(handlePostForm);
    document.querySelectorAll("main form[data-json-method]").forEach(handleJsonForm);
    const contact=document.getElementById("client-contact"),email=document.getElementById("client-email");
    if(contact&&email){const sync=()=>{email.required=contact.value==="Email";};contact.addEventListener("change",sync);sync();}
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initializeUi, { once: true });
  } else {
    initializeUi();
  }
})();
